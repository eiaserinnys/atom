import { useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { request, requestVoid } from '../../api/request';
import { AdminKeysSection } from "./AdminKeysSection";
import { AgentManagementTab } from "./AgentManagementTab";
import { ConfigActionButton, ConfigField, CONFIG_CONTROL_CLASS } from './ConfigFields';

type Person = { id: string; name: string; email: string; role: string; access_scope: string; api_managed: boolean };
type Key = { id: string; name: string; agent_id: string; scope: string; access_scope: string; api_managed: boolean };
type Group = { id: string; name: string };
type Grant = { id: string; node_id: string; user_id: string | null; key_id: string | null; group_id: string | null; everyone: boolean; level: string; source: "manual" | "api" };
type Branch = { id: string; title: string; parent_node_id: string | null };
type Data = {
  people: Person[]; keys: Key[]; groups: Group[]; grants: Grant[]; branches: Branch[];
  members: { group_id: string; user_id: string }[];
};
type Reach = {
  id: string; name: string; identifier: string; subject: string; level: string; wholeTree: boolean;
  grants: { subject_kind: string; subject_id: string | null; grant_node_id: string }[];
};
const endpoint = '/api/config/permissions';
type BranchOption = Branch & { has_children: boolean };

function subjectLabel(name: string, identifier: string) {
  return name === identifier ? identifier : `${name} (${identifier})`;
}

export function BranchOptions({ ancestors, selected, select }: {
  ancestors: Branch[];
  selected: string;
  select: (path: Branch[]) => void;
}) {
  const { t } = useTranslation();
  const [branches, setBranches] = useState<BranchOption[]>();
  const [failed, setFailed] = useState(false);
  const [attempt, setAttempt] = useState(0);
  const parent = ancestors.at(-1)?.id;

  useEffect(() => {
    let current = true;
    const query = parent ? '?' + new URLSearchParams({ parent }) : '';
    void request<BranchOption[]>(endpoint + '/branches' + query).then(result => {
      if (current) setBranches(result);
    }).catch(() => {
      if (current) setFailed(true);
    });
    return () => { current = false; };
  }, [parent, attempt]);

  if (failed) return <div role="alert" className="space-y-2">
    <p>{t('permissions.load_branches_error')}</p>
    <ConfigActionButton tone="secondary" onClick={() => {
      setFailed(false);
      setAttempt(value => value + 1);
    }}>{t('permissions.retry')}</ConfigActionButton>
  </div>;
  if (!branches) return <p role="status" className="text-sm text-muted-foreground">{t('common.loading')}</p>;
  if (!branches.length) return <p className="text-sm text-muted-foreground">{t('permissions.no_branches')}</p>;

  return <ul className="space-y-2">
    {branches.map(branch => <BranchOptionRow key={branch.id} branch={branch} ancestors={ancestors} selected={selected} select={select} />)}
  </ul>;
}

function BranchOptionRow({ branch, ancestors, selected, select }: {
  branch: BranchOption;
  ancestors: Branch[];
  selected: string;
  select: (path: Branch[]) => void;
}) {
  const { t } = useTranslation();
  const [expanded, setExpanded] = useState(false);
  return <li>
    <div className="flex flex-wrap items-center gap-2">
      {Boolean(branch.has_children) && <ConfigActionButton tone="secondary" aria-expanded={expanded}
        aria-label={t(expanded ? 'permissions.collapse_branch' : 'permissions.expand_branch', { title: branch.title })}
        onClick={() => setExpanded(value => !value)}>{expanded ? '▾' : '▸'}</ConfigActionButton>}
      <label className="flex min-w-0 items-center gap-2 break-all text-sm">
        <input type="radio" name="permission-branch" checked={selected === branch.id} onChange={() => select([...ancestors, branch])} />
        {branch.title}
      </label>
    </div>
    {expanded && <div className={ancestors.length < 8 ? "mt-2 border-l border-border pl-2" : "mt-2"}>
      <BranchOptions ancestors={[...ancestors, branch]} selected={selected} select={select} />
    </div>}
  </li>;
}


function branchPath(branch: Branch, branches: ReadonlyMap<string, Branch>) {
  const titles = [branch.title];
  const visited = new Set([branch.id]);
  let parent = branch.parent_node_id;
  while (parent && !visited.has(parent)) {
    visited.add(parent);
    const node = branches.get(parent);
    if (!node) break;
    titles.unshift(node.title);
    parent = node.parent_node_id;
  }
  return titles.join(' / ');
}

export function PermissionsTab() {
  const { t } = useTranslation();
  const levels: Record<string, string> = { read: t('permissions.read'), write: t('permissions.write'), none: t('permissions.no_access') };
  const [data, setData] = useState<Data>();
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const [revision, setRevision] = useState(0);
  const [selection, setSelection] = useState('everyone');
  const [groupName, setGroupName] = useState('');
  const [selectedPath, setSelectedPath] = useState<Branch[]>([]);
  const nodeId = selectedPath.at(-1)?.id;
  const [level, setLevel] = useState('read');
  const [reach, setReach] = useState<Reach[]>();
  const [reachError, setReachError] = useState(false);

  useEffect(() => {
    let current = true;
    void request<Data>(endpoint).then(result => {
      if (current) setData(result);
    }).catch(() => {
      if (current) setError(t('permissions.load_permissions_error'));
    });
    return () => { current = false; };
  }, [revision, t]);

  useEffect(() => {
    if (!nodeId) return;
    let current = true;
    void request<Reach[]>(endpoint + '/reach/' + nodeId).then(result => {
      if (current) setReach(result);
    }).catch(() => {
      if (current) setReachError(true);
    });
    return () => { current = false; };
  }, [nodeId, revision]);

  async function save(change: Record<string, unknown>) {
    setBusy(true);
    setError('');
    try {
      await requestVoid(endpoint, { method: 'POST', body: JSON.stringify(change) });
      setReach(undefined);
      setReachError(false);
      setRevision(value => value + 1);
      return true;
    } catch {
      setError(t('permissions.save_error'));
      return false;
    } finally {
      setBusy(false);
    }
  }

  const [subject, id] = selection.split(':');
  const person = data?.people.find(item => item.id === id);
  const key = data?.keys.find(item => item.id === id);
  const group = data?.groups.find(item => item.id === id);
  const scope = person?.access_scope ?? key?.access_scope;
  const admin = person?.role === 'admin';
  const grants = data?.grants.filter(grant => subject === 'everyone' ? grant.everyone :
    (subject === 'user' ? grant.user_id : subject === 'key' ? grant.key_id : grant.group_id) === id) ?? [];
  const inheritedAccess = data?.grants.some(grant => grant.level !== "none" && (grant.everyone ||
    (person && grant.group_id && data.members.some(member => member.group_id === grant.group_id && member.user_id === person.id))));
  const branchList = [...(data?.branches ?? []), ...selectedPath];
  const branches = new Map(branchList.map(branch => [branch.id, branch]));
  const paths = new Map(Array.from(branches, ([id, branch]) => [id, branchPath(branch, branches)]));
  const heading = 'text-sm font-semibold text-foreground';
  const caption = 'text-sm text-muted-foreground';

  return <div className="space-y-6">
    {error && <div role="alert" className="space-y-2">
      <p>{error}</p>
      <ConfigActionButton tone="secondary" onClick={() => { setError(''); setRevision(value => value + 1); }}>{t('permissions.reload')}</ConfigActionButton>
    </div>}
    <AdminKeysSection />
    <details>
      <summary className="cursor-pointer select-none text-sm font-semibold">{t('permissions.create_key')}</summary>
      <div className="mt-3">
        <AgentManagementTab currentUserRole="admin" permissionsPage onCreated={() => setRevision(value => value + 1)} />
      </div>
    </details>
    <fieldset disabled={!data || busy} className="min-w-0 space-y-6">
      <section className="space-y-3">
        <label className="block">
          <span className={heading}>{t('permissions.subject')}</span>
          <select className={CONFIG_CONTROL_CLASS + ' mt-1 block w-full'} value={selection} onChange={event => {
            setSelection(event.target.value);
            setGroupName(data?.groups.find(item => 'group:' + item.id === event.target.value)?.name ?? '');
            setLevel('read');
          }}>
            <option value="everyone">{t('permissions.everyone')}</option>
            <optgroup label={t('permissions.people')}>{data?.people.map(item => <option key={item.id} value={'user:' + item.id}>{subjectLabel(item.name, item.email)}</option>)}</optgroup>
            <optgroup label={t('permissions.keys')}>{data?.keys.map(item => <option key={item.id} value={'key:' + item.id}>{subjectLabel(item.name, item.agent_id)}</option>)}</optgroup>
            <optgroup label={t('permissions.groups')}>{data?.groups.map(item => <option key={item.id} value={'group:' + item.id}>{item.name}</option>)}</optgroup>
          </select>
        </label>
        {(person?.api_managed || key?.api_managed) && <p className={caption}>{t('permissions.manual_takeback')}</p>}
        {admin ? <p className={caption}>{t('permissions.admin_access')}</p> : scope && <div className="space-y-2">
          <label className="block">
            <span className={heading}>{t('permissions.tree_access')}</span>
            <select aria-label={t('permissions.tree_access')} className={CONFIG_CONTROL_CLASS + ' ml-2'} value={scope} onChange={event => {
              const selected = event.target.value;
              if (selected === 'all' && !window.confirm(t('permissions.confirm_whole'))) return;
              void save({ action: 'scope', subject, id, scope: selected, confirm: selected === 'all' });
            }}>
              <option value="all">{t('permissions.whole_tree')}</option>
              <option value="branches">{t('permissions.selected_branches')}</option>
            </select>
          </label>
          {scope === 'branches' && !grants.some(grant => grant.level !== 'none') &&
            <p className={caption}>{inheritedAccess ? t('permissions.no_direct_grants') : t('permissions.no_branch_access')}</p>}
        </div>}
        {group && <div className="space-y-2">
          <ConfigField label={t('permissions.group_name')} value={groupName} onChange={setGroupName} />
          <div className="flex flex-wrap gap-2">
            <ConfigActionButton disabled={!groupName.trim()} onClick={() => void save({ action: 'renameGroup', id, name: groupName })}>{t('permissions.rename_group')}</ConfigActionButton>
            <ConfigActionButton tone="danger" onClick={() => {
              if (!window.confirm(t('permissions.confirm_delete'))) return;
              void save({ action: 'deleteGroup', id }).then(saved => { if (saved) setSelection('everyone'); });
            }}>{t('permissions.delete_group')}</ConfigActionButton>
          </div>
          <h3 className={heading}>{t('permissions.members')}</h3>
          {data?.people.map(item => <label key={item.id} className="flex items-center gap-2 break-all">
            <input type="checkbox" checked={data.members.some(member => member.group_id === id && member.user_id === item.id)}
              onChange={event => void save({ action: 'membership', id, userId: item.id, member: event.target.checked })} />
            {subjectLabel(item.name, item.email)}
          </label>)}
        </div>}
        {!group && <details>
          <summary className="cursor-pointer select-none text-sm font-semibold">{t('permissions.new_group')}</summary>
          <form className="mt-2" onSubmit={event => {
            event.preventDefault();
            void save({ action: 'createGroup', name: groupName }).then(saved => { if (saved) setGroupName(''); });
          }}>
            <ConfigField label={t('permissions.new_group_name')} value={groupName} onChange={setGroupName} />
            <ConfigActionButton submit disabled={!groupName.trim()}>{t('permissions.create_group')}</ConfigActionButton>
          </form>
        </details>}
      </section>
      <section className="space-y-3">
        <div role="group" aria-labelledby="permission-branch-label" className="space-y-2">
          <h3 id="permission-branch-label" className={heading}>{t('permissions.branch')}</h3>
          {data && <BranchOptions ancestors={[]} selected={nodeId ?? ''} select={path => {
            setReach(undefined);
            setReachError(false);
            setSelectedPath(path);
          }} />}
        </div>
        {(!admin && scope !== 'all' || grants.length > 0) && <p className={caption}>{t('permissions.precedence')}</p>}
        <ul className="space-y-2">
          {grants.map(grant => <li className="flex flex-wrap items-center justify-between gap-2 break-all" key={grant.id}>
            <span>{paths.get(grant.node_id)} · {levels[grant.level]} · {t(grant.source === 'api' ? 'permissions.grant_api' : 'permissions.grant_manual')}</span>
            {grant.source !== 'api' && <ConfigActionButton tone="secondary" onClick={() => void save({ action: 'grant', subject, id, nodeId: grant.node_id, level: null })}>{t('permissions.remove')}</ConfigActionButton>}
          </li>)}
        </ul>
        {!admin && scope !== 'all' && <div className="flex flex-wrap gap-2">
          <select aria-label={t('permissions.grant_level')} className={CONFIG_CONTROL_CLASS} value={level} onChange={event => setLevel(event.target.value)}>
            <option value="read">{t('permissions.read')}</option>
            {subject !== 'everyone' && <option value="write">{t('permissions.write')}</option>}
            <option value="none">{t('permissions.no_access')}</option>
          </select>
          <ConfigActionButton disabled={!nodeId} onClick={() => void save({ action: 'grant', subject, id, nodeId, level })}>{t('permissions.save_grant')}</ConfigActionButton>
        </div>}
      </section>
    </fieldset>
    {nodeId && <section aria-label={t('permissions.reach_heading')} className="space-y-2">
      <h3 className={heading}>{t('permissions.reach_heading')}</h3>
      {reachError ? <p role="alert">{t('permissions.reach_error')}</p> : !reach ? <p className={caption} role="status">{t('permissions.checking')}</p> :
        <ul className="space-y-2">
          {reach.map(item => <li key={item.subject + item.id} className="border-b border-border pb-2 break-all">
            <span>{subjectLabel(item.name, item.identifier)} · {item.subject === 'key' ? t('permissions.key') : t('permissions.person')} · {levels[item.level]}</span>
            <div className={caption}>{item.wholeTree ? t('permissions.whole_tree') : item.grants.map(grant => {
              const label = grant.subject_kind === 'everyone' ? t('permissions.everyone') : grant.subject_kind === 'group'
                ? data?.groups.find(entry => entry.id === grant.subject_id)?.name : t('permissions.direct_grant');
              return [label, paths.get(grant.grant_node_id)].filter(Boolean).join(' · ');
            }).join(', ')}</div>
          </li>)}
        </ul>}
    </section>}
  </div>;
}
