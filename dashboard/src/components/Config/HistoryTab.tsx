import { useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { request } from '../../api/request';
import { ConfigActionButton, ConfigField, CONFIG_CONTROL_CLASS } from './ConfigFields';

import { BranchOptions } from "./PermissionsTab";
type Entry = {
  id: string;
  occurred_at: string;
  kind: typeof kinds[number];
  action: string;
  result: 'ok' | 'denied';
  user_id: string | null;
  user_name: string | null;
  key_id: string | null;
  key_name: string | null;
  node_id: string | null;
  node_title: string | null;
  detail: string | null;
};

type Subject = { id: string; name: string };
const endpoint = '/api/config/history';
const kinds = ['change', 'permission', 'sign_in', 'refused', 'read'] as const;

export function HistoryTab() {
  const { t, i18n } = useTranslation();
  const [enabled, setEnabled] = useState<boolean>();
  const [subject, setSubject] = useState('');
  const [node, setNode] = useState('');
  const [branchTitle, setBranchTitle] = useState("");
  const [chooseBranch, setChooseBranch] = useState(false);
  const [kind, setKind] = useState('');
  const [from, setFrom] = useState('');
  const [to, setTo] = useState('');
  const [query, setQuery] = useState('');
  const [cursor, setCursor] = useState<string | null>(null);
  const [nextCursor, setNextCursor] = useState<string | null>(null);
  const [revision, setRevision] = useState(0);
  const [entries, setEntries] = useState<Entry[]>([]);
  const [status, setStatus] = useState<'loading' | 'ready' | 'error'>('loading');
  const [subjects, setSubjects] = useState<{ people: Subject[]; keys: Subject[] }>({ people: [], keys: [] });

  useEffect(() => {
    const controller = new AbortController();
    request<typeof subjects>('/api/config/permissions', { signal: controller.signal })
      .then(setSubjects)
      .catch(() => { /* Historical identities are also available from the entries. */ });
    return () => controller.abort();
  }, []);

  useEffect(() => {
    const controller = new AbortController();
    const params = new URLSearchParams(query);
    if (cursor) params.set('cursor', cursor);
    request<{ enabled: boolean; entries: Entry[]; nextCursor: string | null }>(endpoint + '?' + params, { signal: controller.signal })
      .then(data => {
        if (controller.signal.aborted) return;
        setEnabled(data.enabled);
        setEntries(previous => cursor ? [...previous, ...data.entries] : data.entries);
        setNextCursor(data.nextCursor);
        setStatus('ready');
      })
      .catch(() => {
        if (!controller.signal.aborted) setStatus('error');
      });
    return () => controller.abort();
  }, [query, cursor, revision]);

  const people = new Map(subjects.people.map(person => [person.id, person.name]));
  const keys = new Map(subjects.keys.map(key => [key.id, key.name]));
  for (const entry of entries) {
    if (entry.user_id && !people.has(entry.user_id)) people.set(entry.user_id, entry.user_name ?? entry.user_id);
    if (entry.key_id && !keys.has(entry.key_id)) keys.set(entry.key_id, entry.key_name ?? entry.key_id);
  }

  return <div className="min-w-0 space-y-4">
    {enabled === false && <p className="text-sm text-muted-foreground">{t('history.disabled')}</p>}
    <form className="space-y-3" onSubmit={event => {
      event.preventDefault();
      const params = new URLSearchParams();
      if (subject) params.set('subject', subject);
      if (node.trim()) params.set('node', node.trim());
      if (kind) params.set('kind', kind);
      if (from) params.set('from', new Date(from).toISOString());
      if (to) params.set('to', new Date(to).toISOString());
      setStatus('loading');
      setCursor(null);
      setNextCursor(null);
      setEntries([]);
      setQuery(params.size ? '?' + params.toString() : '');
      setRevision(value => value + 1);
    }}>
      <div className="grid gap-3 sm:grid-cols-2">
        <label className="block text-sm text-muted-foreground">{t('history.person_or_key')}
          <select className={CONFIG_CONTROL_CLASS + ' mt-1 block w-full'} value={subject} onChange={event => setSubject(event.target.value)}>
            <option value="">{t('history.all_people_and_keys')}</option>
            <optgroup label={t('history.people')}>{[...people].map(([id, name]) => <option key={id} value={'user:' + id}>{name}</option>)}</optgroup>
            <optgroup label={t('history.keys')}>{[...keys].map(([id, name]) => <option key={id} value={'key:' + id}>{name}</option>)}</optgroup>
          </select>
        </label>
        <label className="block text-sm text-muted-foreground">{t('history.kind')}
          <select className={CONFIG_CONTROL_CLASS + ' mt-1 block w-full'} value={kind} onChange={event => setKind(event.target.value)}>
            <option value="">{t('history.all_kinds')}</option>
            {kinds.map(id => <option key={id} value={id}>{t(`history.${id}`)}</option>)}
          </select>
        </label>
        <div className="min-w-0">
          <ConfigField label={t('history.branch_node_id')} value={node} onChange={value => {
            setNode(value);
            setBranchTitle('');
          }} />
          <ConfigActionButton tone="secondary" aria-expanded={chooseBranch} onClick={() => setChooseBranch(value => !value)}>
            {t('history.choose_branch')}
          </ConfigActionButton>
          {branchTitle && <span className="ml-2 break-words text-sm">{branchTitle}</span>}
          {chooseBranch && <div className="mt-2">
            <BranchOptions ancestors={[]} selected={node} select={path => {
              setNode(path.at(-1)?.id ?? '');
              setBranchTitle(path.map(branch => branch.title).join(' / '));
            }} />
          </div>}
        </div>
        <div className="grid gap-2 xl:grid-cols-2">
          <label className="min-w-0 text-sm text-muted-foreground">{t('history.from')}
            <input className={CONFIG_CONTROL_CLASS + ' mt-1 block w-full'} type="datetime-local" value={from} onChange={event => setFrom(event.target.value)} />
          </label>
          <label className="min-w-0 text-sm text-muted-foreground">{t('history.to')}
            <input className={CONFIG_CONTROL_CLASS + ' mt-1 block w-full'} type="datetime-local" value={to} onChange={event => setTo(event.target.value)} />
          </label>
        </div>
      </div>
      <div className="flex flex-wrap items-center gap-2 select-none">
        <ConfigActionButton submit>{t('history.apply_filters')}</ConfigActionButton>
        {(status === 'ready' || cursor) && <a className={CONFIG_CONTROL_CLASS} href={(import.meta.env.VITE_API_BASE_URL ?? '') + endpoint + '.csv' + query}>{t('history.export_csv')}</a>}
      </div>
    </form>
    <div aria-busy={status === 'loading'} className="space-y-2 border-t border-border pt-3">
      {status === 'loading' && !cursor && <p role="status" className="text-sm text-muted-foreground">{t('history.loading')}</p>}
      {status === 'error' && !cursor && <p role="alert" className="text-sm text-node-error">{t('history.error')}</p>}
      {status === 'ready' && !entries.length && <p className="text-sm text-muted-foreground">{t('history.empty')}</p>}
      {entries.map(entry => <div key={entry.id} className="grid gap-1 border-b border-border py-2 text-sm sm:grid-cols-2">
        <div className="min-w-0 break-words">
          <p>{entry.action}</p>
          {entry.detail && <p className="text-muted-foreground">{entry.detail}</p>}
          <p className="text-muted-foreground">{t(`history.${entry.kind}`)} · {t(`history.${entry.result}`)}</p>
        </div>
        <div className="min-w-0 break-words sm:text-right">
          <time dateTime={entry.occurred_at}>{new Date(entry.occurred_at).toLocaleString(i18n.language)}</time>
          <p className="text-muted-foreground">{[entry.user_name ?? entry.user_id, entry.key_name ?? entry.key_id].filter(Boolean).join(' · ') || t('history.unknown_caller')}</p>
          {entry.node_id && <p className="text-muted-foreground">{entry.node_title && <>{entry.node_title} · </>}{entry.node_id}</p>}
        </div>
      </div>)}
      {cursor && status === 'error' && <p role="alert" className="text-sm text-node-error">{t('history.load_more_error')}</p>}
      {nextCursor && <ConfigActionButton tone="secondary" disabled={status === 'loading'} onClick={() => {
        setStatus('loading');
        setCursor(nextCursor);
        setRevision(value => value + 1);
      }}>{cursor && status === 'loading' ? t('history.loading_more') : t('history.load_more')}</ConfigActionButton>}
    </div>
  </div>;
}
