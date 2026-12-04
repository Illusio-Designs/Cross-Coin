const ACTIONS = {
  confirmcod: 'Confirmed delivery address',
  rejectcod: 'Reported an incorrect address',
  ndrretry: 'Requested another delivery attempt',
  ndraddress: 'Requested a delivery address change',
  ndrcancel: 'Requested delivery cancellation',
};

export function messageAction(body) {
  if (typeof body !== 'string') return null;
  const match = body.trim().match(/^(confirm_?cod|reject_?cod|ndr_?retry|ndr_?address|ndr_?cancel)_?([a-z]{2,4}-[a-z0-9]+-[a-z0-9]+)$/i);
  if (!match) return null;
  return { label: ACTIONS[match[1].replaceAll('_', '').toLowerCase()], order: match[2].toUpperCase() };
}

export function messageActionPreview(body) {
  const action = messageAction(body);
  return action ? action.label : body;
}

export function buttonLabel(body) {
  const text = String(body || '').trim();
  return !text || /^[a-z0-9-]+[_:][a-z0-9_:-]+$/i.test(text) ? 'Customer selected an option' : text;
}
