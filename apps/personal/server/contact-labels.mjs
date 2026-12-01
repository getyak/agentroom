import { APIError, id } from './store.mjs';
import { friendsOrigin } from './friends-service.mjs';

const kind = 'contact_label_state';
const stateId = 'workspace';
const actions = {
  assign: ['target', 'name'],
  unassign: ['target', 'labelId'],
  rename: ['labelId', 'name'],
  delete: ['labelId'],
};
const contactIdPattern = /^[A-Za-z0-9_-]{1,160}$/;
const labelIdPattern = /^label_[a-f0-9-]{36}$/;
const profileCodePattern = /^AR(?:-[0-9A-F]{4}){3}$/;
const mxid = value => value.length <= 255 && /^@[^:\s/?#]+:[^\s/?#]+$/u.test(value);
const roomId = value => value.length <= 255 && /^![^\s/?#]+$/u.test(value);
const invalidTarget = () => new APIError(400, 'contact_label_target_invalid', '联系人或 Agent 的标签目标无效');
const normalizedNameKey = name => name.toLowerCase();

function readTarget(value) {
  if (typeof value !== 'string' || !value.length || value.length > 2048) throw invalidTarget();
  let tuple;
  try { tuple = JSON.parse(value); } catch { throw invalidTarget(); }
  if (!Array.isArray(tuple) || !tuple.every(item => typeof item === 'string' && item.isWellFormed() && !/\p{Cc}/u.test(item))) throw invalidTarget();
  const [scope, first, second, third] = tuple;
  switch (scope) {
    case 'contact':
      if (tuple.length !== 2 || !contactIdPattern.test(first)) throw invalidTarget();
      break;
    case 'matrix':
      if (tuple.length !== 3 || !mxid(first) || !mxid(second)) throw invalidTarget();
      break;
    case 'matrix-agent':
      if (tuple.length !== 4 || !mxid(first) || !roomId(second) || !/^[a-f0-9]{64}$/.test(third)) throw invalidTarget();
      break;
    case 'friends': {
      if (tuple.length !== 4 || first.length > 512 || !profileCodePattern.test(second) || !profileCodePattern.test(third)) throw invalidTarget();
      let origin;
      try { origin = friendsOrigin(first); } catch { throw invalidTarget(); }
      if (first !== origin) throw invalidTarget();
      break;
    }
    default: throw invalidTarget();
  }
  return { key: JSON.stringify(tuple), contactId: scope === 'contact' ? first : undefined };
}

function readName(value) {
  const name = typeof value === 'string' && value.length <= 256 ? value.normalize('NFKC').trim() : '';
  if (!name || [...name].length > 24 || !name.isWellFormed() || /\p{Cc}/u.test(name)) {
    throw new APIError(400, 'contact_label_name_invalid', '标签名称须为 1–24 个字符，且不能包含控制字符');
  }
  return name;
}

function snapshot({ revision, labels, assignments }) {
  return { revision, labels, assignments };
}

export function readContactLabels(store) {
  const document = store.get(kind, stateId);
  return document ? snapshot(document) : { revision: 0, labels: [], assignments: {} };
}

function unassign(assignments, target, labelId) {
  const previous = assignments[target];
  if (!previous?.includes(labelId)) return false;
  const next = previous.filter(id => id !== labelId);
  if (next.length) assignments[target] = next;
  else delete assignments[target];
  return true;
}

function update(state, input) {
  const { action, target, labelId, name } = input;
  const { labels, assignments } = state;
  if (action === 'assign') {
    let label = labels.find(label => normalizedNameKey(label.name) === normalizedNameKey(name));
    if (!label) {
      label = { id: id('label'), name };
      labels.push(label);
    }
    const existing = assignments[target] ?? [];
    if (existing.includes(label.id)) return false;
    assignments[target] = [...existing, label.id];
    return true;
  }
  if (action === 'unassign') return unassign(assignments, target, labelId);
  const labelIndex = labels.findIndex(label => label.id === labelId);
  if (action === 'delete') {
    if (labelIndex < 0) return false;
    labels.splice(labelIndex, 1);
    for (const key of Object.keys(assignments)) unassign(assignments, key, labelId);
    return true;
  }
  if (labelIndex < 0) throw new APIError(404, 'contact_label_not_found', '找不到这个标签，请刷新后重试');
  if (labels[labelIndex].name === name) return false;
  if (labels.some(label => label.id !== labelId && normalizedNameKey(label.name) === normalizedNameKey(name))) {
    throw new APIError(409, 'contact_label_name_conflict', '这个标签名称已存在，请换一个名称');
  }
  labels[labelIndex].name = name;
  return true;
}

export function changeContactLabels(store, body) {
  const { action, labelId } = body;
  const fields = typeof action === 'string' && Object.hasOwn(actions, action) ? actions[action] : [];
  if (!fields.length || Object.keys(body).length !== fields.length + 1 || !fields.every(field => Object.hasOwn(body, field))) {
    throw new APIError(400, 'contact_label_action_invalid', '标签操作参数无效');
  }
  const target = fields.includes('target') ? readTarget(body.target) : undefined;
  const name = fields.includes('name') ? readName(body.name) : undefined;
  if (fields.includes('labelId') && (typeof labelId !== 'string' || !labelIdPattern.test(labelId))) {
    throw new APIError(400, 'contact_label_id_invalid', '请选择一个有效的标签');
  }
  return store.transaction(() => {
    if (action === 'assign' && target.contactId) store.require('contact', target.contactId);
    const state = readContactLabels(store);
    if (!update(state, { action, target: target?.key, labelId, name })) return { state, changed: false };
    const document = store.put(kind, { ...state, id: stateId, revision: state.revision + 1 });
    return { state: snapshot(document), changed: true };
  });
}
