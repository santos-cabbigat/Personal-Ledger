-- Apply only after the owner web app has been deployed; configurePersonalSync
-- activates delivery after the first reconciliation has been reviewed.
create extension if not exists pg_net with schema extensions;

create table if not exists ledger.sync_config (
 singleton boolean primary key default true check (singleton),
 webhook_url text not null,
 webhook_secret text not null,
 active boolean not null default false
);
revoke all on ledger.sync_config from public, anon, authenticated;

create table if not exists ledger.sync_events (
 seq bigint generated always as identity primary key,
 entry_key uuid not null,
 revision uuid not null,
 operation text not null check(operation in ('upsert','delete','catalog')),
 payload jsonb not null,
 attempts integer not null default 0,
 last_error text,
 created_at timestamptz not null default now(),
 unique(entry_key,revision)
);
revoke all on ledger.sync_events from public, anon, authenticated;

create table if not exists ledger.sync_links (
 entry_key uuid primary key references ledger.entries(key),
 book text not null, id text not null, revision uuid not null,
 unique(book,id)
);
revoke all on ledger.sync_links from public, anon, authenticated;

create table if not exists ledger.sync_conflicts (
 book text not null, id text not null, reason text not null,
 sheet_record jsonb, detected_at timestamptz not null default now(),
 primary key(book,id)
);
revoke all on ledger.sync_conflicts from public, anon, authenticated;

create table if not exists ledger.sheet_sync_failures (
 seq bigint generated always as identity primary key,
 book text not null, entry_id text not null default '',
 reason text not null, record jsonb, failed_at timestamptz not null default now()
);
revoke all on ledger.sheet_sync_failures from public, anon, authenticated;

create or replace function ledger.signal_sync() returns void language plpgsql security definer set search_path='' as $$
declare cfg ledger.sync_config%rowtype;
begin
 select * into cfg from ledger.sync_config where singleton and active;
 if found then
   perform net.http_post(url:=cfg.webhook_url,
     body:=jsonb_build_object('secret',cfg.webhook_secret),
     headers:='{"Content-Type":"application/json"}'::jsonb,
     timeout_milliseconds:=15000);
 end if;
end $$;

create or replace function ledger.enqueue_sync() returns trigger language plpgsql security definer set search_path='' as $$
declare row_value ledger.entries%rowtype;
begin
 if (tg_op='INSERT' and new.summary) or (tg_op='UPDATE' and new.summary) then return new; end if;
 if tg_op='DELETE' then row_value:=old; else row_value:=new; end if;
 if tg_op='INSERT' or tg_op='DELETE' or old.revision is distinct from new.revision then
   insert into ledger.sync_events(entry_key,revision,operation,payload)
   values(row_value.key,row_value.revision,
     case when tg_op='DELETE' or row_value.abandoned then 'delete' else 'upsert' end,
     to_jsonb(row_value)) on conflict do nothing;
   perform ledger.signal_sync();
 end if;
 return coalesce(new,old);
end $$;

drop trigger if exists sync_entry_changes on ledger.entries;
create trigger sync_entry_changes after insert or update of revision or delete on ledger.entries
 for each row execute function ledger.enqueue_sync();

create or replace function ledger.enqueue_catalog_sync() returns trigger language plpgsql security definer set search_path='' as $$
begin
 insert into ledger.sync_events(entry_key,revision,operation,payload)
 values(gen_random_uuid(),gen_random_uuid(),'catalog',jsonb_build_object('book',coalesce(new.book,old.book))) ;
 perform ledger.signal_sync();
 return coalesce(new,old);
end $$;
drop trigger if exists sync_account_changes on ledger.accounts;
create trigger sync_account_changes after insert or update or delete on ledger.accounts
 for each row execute function ledger.enqueue_catalog_sync();

-- Journal edits from the Sheet use the same posting account, amount, balance,
-- and date rules as the app. Unknown account codes can resolve only to a
-- unique account with the same name and classification in the selected book.
create or replace function ledger.sheet_change(p jsonb) returns jsonb language plpgsql security definer set search_path='' as $$
declare b text:=p->>'book'; ident text:=p->>'id'; d date; e ledger.entries%rowtype;
        l jsonb; acct ledger.accounts%rowtype; normalized jsonb:='[]'::jsonb;
        dr numeric; cr numeric; total_dr numeric:=0; total_cr numeric:=0; codes text[]:='{}';
        actor text:=lower(coalesce(p->>'actor','')); base text:=p->>'baseRevision';
        same_postings boolean;
begin
 perform pg_advisory_xact_lock(382881,23);
 if not exists(select 1 from ledger.members m where m.email=actor and
     (m.owner or exists(select 1 from ledger.book_access ba where ba.email=actor and ba.book=b and ba.role='editor')))
 then raise exception 'The Sheet editor does not have posting access.' using errcode='42501'; end if;
 if not exists(select 1 from ledger.books where name=b) or length(ident) not between 1 and 80
   or coalesce(p->>'date','') !~ '^\d{4}-\d{2}-\d{2}$'
   or length(trim(coalesce(p->>'memo',''))) not between 1 and 180
   or coalesce(jsonb_array_length(p->'lines'),0) not between 2 and 40
 then raise exception 'Complete the book, ID, date, description and journal lines.'; end if;
 d:=(p->>'date')::date;
 for l in select value from jsonb_array_elements(p->'lines') loop
   select * into acct from ledger.accounts where book=b and use='Posting' and code=l->>'code';
   if not found then
     select * into acct from ledger.accounts where book=b and use='Posting' and name=l->>'name' and type=l->>'type';
     if not found or (select count(*) from ledger.accounts where book=b and use='Posting' and name=l->>'name' and type=l->>'type')<>1
     then raise exception 'Account code or name is not uniquely mapped in Supabase.'; end if;
   end if;
   if acct.name is distinct from l->>'name' or acct.type is distinct from l->>'type'
   then raise exception 'Account name or classification differs from Supabase.'; end if;
   dr:=coalesce((l->>'debit')::numeric,0); cr:=coalesce((l->>'credit')::numeric,0);
   if dr<0 or cr<0 or dr>99999999999.99 or cr>99999999999.99
     or (dr>0)=(cr>0) or dr<>round(dr,2) or cr<>round(cr,2)
   then raise exception 'Use one debit or credit per line, to two decimals.'; end if;
   codes:=array_append(codes,acct.code);total_dr:=total_dr+dr;total_cr:=total_cr+cr;
   normalized:=normalized||jsonb_build_array(jsonb_build_object('code',acct.code,'name',acct.name,'type',acct.type,
     'debit',dr,'credit',cr,'lineMemo',left(coalesce(l->>'lineMemo',p->>'memo'),180),
     'reference',upper(coalesce(l->>'reference','')),'project',coalesce(l->>'project',''),
     'category',coalesce(l->>'category','')));
 end loop;
 if total_dr<>total_cr or (select count(distinct code) from unnest(codes) code)<2
 then raise exception 'Balance both sides across two accounts.'; end if;
 select * into e from ledger.entries where book=b and id=ident for update;
 if found and (e.summary or (base is not null and e.revision::text<>base)) then
   insert into ledger.sync_conflicts(book,id,reason,sheet_record)
   values(b,ident,'The app entry changed while the Sheet was edited.',p)
   on conflict(book,id) do update set reason=excluded.reason,sheet_record=excluded.sheet_record,detected_at=now();
   return jsonb_build_object('conflict',true);
 end if;
 if found and base is null then
   -- An unmarked legacy row must never replace an existing journal entry.
   same_postings=(select coalesce(jsonb_agg(jsonb_build_array(x->>'code',(x->>'debit')::numeric,(x->>'credit')::numeric) order by x->>'code'), '[]'::jsonb)
       from jsonb_array_elements(e.lines) x)
     =(select coalesce(jsonb_agg(jsonb_build_array(x->>'code',(x->>'debit')::numeric,(x->>'credit')::numeric) order by x->>'code'), '[]'::jsonb)
       from jsonb_array_elements(normalized) x);
   if not same_postings then
     insert into ledger.sync_conflicts(book,id,reason,sheet_record)
     values(b,ident,'Existing entry differs. Review both versions.',p)
     on conflict(book,id) do update set reason=excluded.reason,sheet_record=excluded.sheet_record,detected_at=now();
     return jsonb_build_object('conflict',true);
   end if;
   return jsonb_build_object('key',e.key,'revision',e.revision,'matched',true);
 end if;
 if found then
   update ledger.entries set day=d,memo=trim(p->>'memo'),lines=normalized,draft=case when e.draft then coalesce((p->>'draft')::boolean,false) else false end,
      abandoned=false,revision=gen_random_uuid(),archived=null where key=e.key returning * into e;
 else
   insert into ledger.entries(book,id,day,memo,lines,poster,draft)
   values(b,ident,d,trim(p->>'memo'),normalized,actor,coalesce((p->>'draft')::boolean,false)) returning * into e;
 end if;
 delete from ledger.sync_conflicts where book=b and id=ident;
 return jsonb_build_object('key',e.key,'revision',e.revision);
end $$;

-- The existing archive proof is held only by the workbook owner. The callback
-- secret never goes into a public RPC response or the repository.
create or replace function public.personal_ledger_sync(action text, proof text, p jsonb default '{}')
returns jsonb language plpgsql security definer set search_path='' as $$
declare cfg ledger.settings%rowtype; c ledger.sync_config%rowtype; result jsonb; item record;
begin
 select * into cfg from ledger.settings;
 if proof is null or length(proof)<40 or
    encode(sha256(convert_to(proof,'UTF8')),'hex') is distinct from cfg.archive_key_hash
 then raise exception 'Sync connection unauthorized.' using errcode='42501'; end if;
 case action
 when 'configure' then
   if coalesce(p->>'url','') !~ '^https://script[.]google[.]com/macros/s/[^/]+/exec$'
     or length(coalesce(p->>'secret',''))<64 then raise exception 'Invalid owner callback.'; end if;
   insert into ledger.sync_config(singleton,webhook_url,webhook_secret,active)
   values(true,p->>'url',p->>'secret',false)
   on conflict(singleton) do update set webhook_url=excluded.webhook_url,webhook_secret=excluded.webhook_secret,active=false;
   return 'true';
 when 'activate' then
   update ledger.sync_config set active=true where singleton;
   if not found then raise exception 'Configure the owner callback first.'; end if;
   perform ledger.signal_sync();return 'true';
 when 'batch' then
   select coalesce(jsonb_agg(to_jsonb(x) order by x.seq),'[]') into result from
     (select q.seq,q.entry_key,q.revision,q.operation,q.payload,
       (q.operation<>'catalog' and e.revision is distinct from q.revision) stale
       from ledger.sync_events q left join ledger.entries e on e.key=q.entry_key
       order by (q.attempts>0),q.seq limit 20) x;
   return result;
 when 'ack' then
   with done as (delete from ledger.sync_events where seq=(p->>'seq')::bigint and revision=(p->>'revision')::uuid returning *)
   insert into ledger.sync_links(entry_key,book,id,revision)
   select d.entry_key,d.payload->>'book',d.payload->>'id',d.revision from done d
     join ledger.entries e on e.key=d.entry_key and e.revision=d.revision where d.operation='upsert'
   on conflict(entry_key) do update set book=excluded.book,id=excluded.id,revision=excluded.revision;
   if p->>'operation'='delete' then delete from ledger.sync_links where entry_key=(p->>'key')::uuid; end if;
   return to_jsonb(found);
 when 'fail' then
   update ledger.sync_events set attempts=attempts+1,last_error=left(p->>'error',300)
   where seq=(p->>'seq')::bigint and revision=(p->>'revision')::uuid;
   return to_jsonb(found);
 when 'snapshot' then
   select jsonb_build_object('accounts',(select coalesce(jsonb_agg(to_jsonb(a)),'[]'::jsonb) from ledger.accounts a),
     'entries',(select coalesce(jsonb_agg(to_jsonb(e)),'[]'::jsonb) from ledger.entries e),
     'links',(select coalesce(jsonb_agg(to_jsonb(l)),'[]'::jsonb) from ledger.sync_links l),
     'pendingUpserts',(select coalesce(jsonb_agg(distinct q.entry_key),'[]'::jsonb) from ledger.sync_events q where q.operation='upsert'),
     'conflicts',(select coalesce(jsonb_agg(to_jsonb(x)),'[]'::jsonb) from ledger.sync_conflicts x),
     'sheetFailures',(select coalesce(jsonb_agg(to_jsonb(f)),'[]'::jsonb) from ledger.sheet_sync_failures f)) into result;
   return result;
 when 'sheetUpsert' then return ledger.sheet_change(p);
 when 'sheetFail' then
   delete from ledger.sheet_sync_failures where book=p->>'book' and entry_id=coalesce(p->>'id','');
   insert into ledger.sheet_sync_failures(book,entry_id,reason,record)
   values(p->>'book',coalesce(p->>'id',''),left(p->>'error',300),p->'record');
   return 'true';
 when 'clearSheetFailures' then
   delete from ledger.sheet_sync_failures where book=p->>'book';
   return 'true';
 when 'sheetDelete' then
   perform pg_advisory_xact_lock(382881,23);
   if not exists(select 1 from ledger.members m where m.email=lower(p->>'actor') and
       (m.owner or exists(select 1 from ledger.book_access ba where ba.email=m.email and ba.book=p->>'book' and ba.role='editor')))
   then raise exception 'The Sheet editor does not have posting access.' using errcode='42501'; end if;
   update ledger.entries set abandoned=true,revision=gen_random_uuid(),archived=null
   where key=(p->>'key')::uuid and revision=(p->>'revision')::uuid and not summary and not abandoned;
   if not found then
     insert into ledger.sync_conflicts(book,id,reason,sheet_record)
     values(p->>'book',p->>'id','Entry changed before Sheet deletion.',p)
     on conflict(book,id) do update set reason=excluded.reason,sheet_record=excluded.sheet_record,detected_at=now();
   end if;
   return to_jsonb(found);
 when 'requeue' then
   insert into ledger.sync_events(entry_key,revision,operation,payload)
   select e.key,e.revision,case when e.abandoned then 'delete' else 'upsert' end,to_jsonb(e)
   from ledger.entries e where not e.summary on conflict do nothing;
   return jsonb_build_object('pending',(select count(*) from ledger.sync_events));
 else raise exception 'Unknown sync action.'; end case;
end $$;
revoke all on function public.personal_ledger_sync(text,text,jsonb) from public,anon,authenticated;
grant execute on function public.personal_ledger_sync(text,text,jsonb) to anon;

create or replace function public.personal_sync_retry() returns jsonb language plpgsql security definer set search_path='' as $$
declare pending integer; c ledger.sync_config%rowtype;
begin
 perform ledger.actor(true);
 select count(*) into pending from ledger.sync_events;
 select * into c from ledger.sync_config where singleton and active;
 if found then
   perform net.http_post(url:=c.webhook_url,body:=jsonb_build_object('secret',c.webhook_secret,'retry',true),
     headers:='{"Content-Type":"application/json"}'::jsonb,timeout_milliseconds:=15000);
 end if;
 return jsonb_build_object('pending',pending);
end $$;
revoke all on function public.personal_sync_retry() from public,anon,authenticated;
grant execute on function public.personal_sync_retry() to authenticated;

create or replace function public.personal_sync_status() returns jsonb language plpgsql security definer set search_path='' as $$
begin
 perform ledger.actor(true);
 return jsonb_build_object(
   'active',coalesce((select active from ledger.sync_config where singleton),false),
   'pending',(select count(*) from ledger.sync_events),
   'failed',(select count(*) from ledger.sync_events where attempts>0),
   'conflicts',(select count(*) from ledger.sync_conflicts),
   'sheetFailures',(select count(*) from ledger.sheet_sync_failures));
end $$;
revoke all on function public.personal_sync_status() from public,anon,authenticated;
grant execute on function public.personal_sync_status() to authenticated;
