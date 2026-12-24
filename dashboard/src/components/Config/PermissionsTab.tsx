import { useEffect, useState } from 'react';
import { request, requestVoid } from '../../api/request';
import { AgentManagementTab } from "./AgentManagementTab";
import { ConfigActionButton, ConfigField, CONFIG_CONTROL_CLASS } from './ConfigFields';

type Person = { id: string; name: string; role: string; access_scope: string };
type Key = { id: string; name: string; scope: string; access_scope: string };
type Group = { id: string; name: string };
type Grant = { id: string; node_id: string; user_id: string | null; key_id: string | null; group_id: string | null; everyone: boolean; level: string };
type Branch = { id: string; title: string; parent_node_id: string | null };
type Data = {
  people: Person[]; keys: Key[]; groups: Group[]; grants: Grant[]; branches: Branch[];
  members: { group_id: string; user_id: string }[];
};
type Reach = {
  id: string; name: string; subject: string; level: string; wholeTree: boolean;
  grants: { subject_kind: string; subject_id: string | null; grant_node_id: string }[];
};
const endpoint = '/api/config/permissions';
const levels: Record<string, string> = { read: 'Read', write: 'Write', none: 'No access' };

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
  const [data, setData] = useState<Data>();
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const [revision, setRevision] = useState(0);
  const [selection, setSelection] = useState('everyone');
  const [groupName, setGroupName] = useState('');
  const [nodeId, setNodeId] = useState('');
  const [level, setLevel] = useState('read');
  const [reach, setReach] = useState<Reach[]>();
  const [reachError, setReachError] = useState(false);

  useEffect(() => {
    let current = true;
    void request<Data>(endpoint).then(result => {
      if (current) setData(result);
    }).catch(() => {
      if (current) setError('Could not load permissions.');
    });
    return () => { current = false; };
  }, [revision]);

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
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : 'Could not save permissions.');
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
  const branches = new Map(data?.branches.map(branch => [branch.id, branch]));
  const paths = new Map(data?.branches.map(branch => [branch.id, branchPath(branch, branches)]));
  const heading = 'text-sm font-semibold text-foreground';
  const caption = 'text-sm text-muted-foreground';

  return <div className="space-y-6">
    {error && <div role="alert" className="space-y-2">
      <p>{error}</p>
      <ConfigActionButton tone="secondary" onClick={() => { setError(''); setRevision(value => value + 1); }}>Reload permissions</ConfigActionButton>
    </div>}
    <details>
      <summary className="cursor-pointer select-none text-sm font-semibold">Create key</summary>
      <div className="mt-3">
        <AgentManagementTab currentUserRole="admin" permissionsPage onCreated={() => setRevision(value => value + 1)} />
      </div>
    </details>
    <fieldset disabled={!data || busy} className="min-w-0 space-y-6">
      <section className="space-y-3">
        <label className="block">
          <span className={heading}>Manage permissions for</span>
          <select className={CONFIG_CONTROL_CLASS + ' mt-1 block w-full'} value={selection} onChange={event => {
            setSelection(event.target.value);
            setGroupName(data?.groups.find(item => 'group:' + item.id === event.target.value)?.name ?? '');
            setLevel('read');
          }}>
            <option value="everyone">Everyone</option>
            <optgroup label="People">{data?.people.map(item => <option key={item.id} value={'user:' + item.id}>{item.name}</option>)}</optgroup>
            <optgroup label="Keys">{data?.keys.map(item => <option key={item.id} value={'key:' + item.id}>{item.name}</option>)}</optgroup>
            <optgroup label="Groups">{data?.groups.map(item => <option key={item.id} value={'group:' + item.id}>{item.name}</option>)}</optgroup>
          </select>
        </label>
        {admin ? <p className={caption}>Admins always have whole-tree access.</p> : scope && <div className="space-y-2">
          <label className="block">
            <span className={heading}>Tree access</span>
            <select aria-label="Tree access" className={CONFIG_CONTROL_CLASS + ' ml-2'} value={scope} onChange={event => {
              const selected = event.target.value;
              if (selected === 'all' && !window.confirm('Give this account access to the whole tree?')) return;
              void save({ action: 'scope', subject, id, scope: selected, confirm: selected === 'all' });
            }}>
              <option value="all">Whole tree</option>
              <option value="branches">Selected branches</option>
            </select>
          </label>
          {scope === 'branches' && !grants.some(grant => grant.level !== 'none') &&
            <p className={caption}>{inheritedAccess ? 'No direct grants. Check a branch for inherited access.' : 'No branch access.'}</p>}
        </div>}
        {group && <div className="space-y-2">
          <ConfigField label="Group name" value={groupName} onChange={setGroupName} />
          <div className="flex flex-wrap gap-2">
            <ConfigActionButton disabled={!groupName.trim()} onClick={() => void save({ action: 'renameGroup', id, name: groupName })}>Rename group</ConfigActionButton>
            <ConfigActionButton tone="danger" onClick={() => {
              if (!window.confirm('Delete this group and its grants?')) return;
              void save({ action: 'deleteGroup', id }).then(saved => { if (saved) setSelection('everyone'); });
            }}>Delete group</ConfigActionButton>
          </div>
          <h3 className={heading}>Members</h3>
          {data?.people.map(item => <label key={item.id} className="flex items-center gap-2 break-all">
            <input type="checkbox" checked={data.members.some(member => member.group_id === id && member.user_id === item.id)}
              onChange={event => void save({ action: 'membership', id, userId: item.id, member: event.target.checked })} />
            {item.name}
          </label>)}
        </div>}
        {!group && <details>
          <summary className="cursor-pointer select-none text-sm font-semibold">New group</summary>
          <form className="mt-2" onSubmit={event => {
            event.preventDefault();
            void save({ action: 'createGroup', name: groupName }).then(saved => { if (saved) setGroupName(''); });
          }}>
            <ConfigField label="New group name" value={groupName} onChange={setGroupName} />
            <ConfigActionButton submit disabled={!groupName.trim()}>Create group</ConfigActionButton>
          </form>
        </details>}
      </section>
      <section className="space-y-3">
        <label className="block">
          <span className={heading}>Branch</span>
          <select aria-label="Branch" className={CONFIG_CONTROL_CLASS + ' mt-1 block w-full'} value={nodeId} onChange={event => {
            setReach(undefined);
            setReachError(false);
            setNodeId(event.target.value);
          }}>
            <option value="">Select a branch</option>
            {Array.from(paths, ([branchId, path]) => <option key={branchId} value={branchId}>{path}</option>)}
          </select>
        </label>
        {!admin && scope !== 'all' && <>
          <p className={caption}>No access hides a branch inside an open branch for this subject. A grant from a different subject can still give access.</p>
          <ul className="space-y-2">
            {grants.map(grant => <li className="flex flex-wrap items-center justify-between gap-2 break-all" key={grant.id}>
              <span>{paths.get(grant.node_id)} · {levels[grant.level]}</span>
              <ConfigActionButton tone="secondary" onClick={() => void save({ action: 'grant', subject, id, nodeId: grant.node_id, level: null })}>Remove</ConfigActionButton>
            </li>)}
          </ul>
          <div className="flex flex-wrap gap-2">
            <select aria-label="Grant level" className={CONFIG_CONTROL_CLASS} value={level} onChange={event => setLevel(event.target.value)}>
              <option value="read">Read</option>
              {subject !== 'everyone' && <option value="write">Write</option>}
              <option value="none">No access</option>
            </select>
            <ConfigActionButton disabled={!nodeId} onClick={() => void save({ action: 'grant', subject, id, nodeId, level })}>Save grant</ConfigActionButton>
          </div>
        </>}
      </section>
    </fieldset>
    {nodeId && <section aria-label="Who can reach this branch" className="space-y-2">
      <h3 className={heading}>Who can reach this branch</h3>
      {reachError ? <p role="alert">Could not load branch access.</p> : !reach ? <p className={caption} role="status">Checking branch access…</p> :
        <ul className="space-y-2">
          {reach.map(item => <li key={item.subject + item.id} className="border-b border-border pb-2 break-all">
            <span>{item.name} · {item.subject === 'key' ? 'Key' : 'Person'} · {levels[item.level]}</span>
            <div className={caption}>{item.wholeTree ? 'Whole tree' : item.grants.map(grant => {
              const label = grant.subject_kind === 'everyone' ? 'Everyone' : grant.subject_kind === 'group'
                ? data?.groups.find(entry => entry.id === grant.subject_id)?.name : 'Direct grant';
              return [label, paths.get(grant.grant_node_id)].filter(Boolean).join(' · ');
            }).join(', ')}</div>
          </li>)}
        </ul>}
    </section>}
  </div>;
}
