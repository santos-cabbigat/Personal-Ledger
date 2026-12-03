-- Apply to the existing Personal Ledger project after updating the owner Apps Script.
create or replace function public.personal_ledger(action text,p jsonb default '{}') returns jsonb language plpgsql security definer set search_path='' as $$
declare cfg ledger.settings%rowtype; e text; value text; n bigint; result jsonb;
begin
 e:=ledger.actor(action in ('preview','compact','renameLedger','saveBookType','status'));
 select * into cfg from ledger.settings;
 if not coalesce(cfg.initialized,false) then raise exception 'The existing workbook has not finished importing.'; end if;
 case action
 when 'listAccess','saveAccess','revokeAccess' then return ledger.manage_access(action,p);
 when 'abandonDraft' then
   perform pg_advisory_xact_lock(382881,23);
   update ledger.entries set abandoned=true, revision=gen_random_uuid(),archived=null where key=(p->>'groupKey')::uuid and draft and not abandoned and revision=(p->>'revision')::uuid and ledger.book_allowed(book,true);
   if not found then raise exception 'Draft changed or is no longer available. Refresh the journal.'; end if;
   return 'true';
 when 'deleteEntry' then
   perform pg_advisory_xact_lock(382881,23);
   update ledger.entries set abandoned=true, revision=gen_random_uuid(), archived=null
   where key=(p->>'groupKey')::uuid and revision=(p->>'revision')::uuid
     and not summary and not abandoned and ledger.book_allowed(book,true);
   if not found then raise exception 'Entry changed or is no longer available. Refresh the journal.'; end if;
   return 'true';
 when 'state' then return ledger.state();
 when 'postEntry' then return to_jsonb(ledger.post(p));
 when 'status' then
   n:=pg_database_size(current_database());
   return jsonb_build_object('bytes',n,'limitBytes',524288000,'lastArchive',cfg.last_archive,
   'pending',(select count(*) from ledger.archive_queue),'summaries',(select count(*) from ledger.entries where summary));
 when 'preview' then return ledger.cleanup(p,false);
 when 'compact' then return ledger.cleanup(p,true);
 when 'renameLedger' then value:=trim(p->>'name'); if coalesce(length(value),0) not between 1 and 60 then raise exception 'Enter an app name.'; end if;
   update ledger.settings set title=value where singleton;
 when 'saveBookType' then value:=trim(p->>'name'); if coalesce(length(value),0) not between 1 and 80 then raise exception 'Enter a book name.'; end if;
   insert into ledger.books values(value) on conflict do nothing;
 when 'saveAccount' then
   if not ledger.book_allowed(p->>'book',true) then raise exception 'Editing is not allowed for this book.' using errcode='42501'; end if;
   if coalesce(p->>'code','') !~ '^[1-9][0-9]{1,9}$' or length(trim(coalesce(p->>'name',''))) not between 1 and 80 then raise exception 'Enter an account code and name.'; end if;
   if coalesce(p->>'parent','')<>'' and not exists(select 1 from ledger.accounts where book=p->>'book' and code=p->>'parent' and use='Group' and type=p->>'type') then raise exception 'Choose a parent group of the same classification.'; end if;
   insert into ledger.accounts values(p->>'book',p->>'code',trim(p->>'name'),p->>'type',coalesce(p->>'parent',''),p->>'use',coalesce(p->>'role',''));value:=p->>'code';
 else raise exception 'Unknown ledger operation.';
 end case;
 insert into ledger.archive_queue(key,revision,content) values(gen_random_uuid(),gen_random_uuid(),jsonb_build_object('catalog',ledger.catalog()));
 return to_jsonb(value);
end $$;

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
