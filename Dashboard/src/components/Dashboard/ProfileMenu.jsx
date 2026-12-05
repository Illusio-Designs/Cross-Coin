/**
 * Header profile menu — avatar → dropdown → (Edit profile · Logout).
 *
 * Reads the signed-in staff user straight from AuthContext, which is
 * hydrated by the `/api/users/me` ("Me") API. Editing saves through
 * userService.updateProfile (PUT /api/users/profile) and then re-runs
 * checkAuth() so the header reflects the change immediately.
 *
 * This replaces the old sidebar "Logout" row — logout now lives here and
 * calls the real AuthContext.logout() (clears token + hits the API) rather
 * than the previous hard redirect that left the session alive.
 */

import { useState } from 'react';
import { Avatar } from '../base/avatar/avatar';
import { ContextMenu, ContextMenuItem, ContextMenuTrigger } from '../base/context-menu/context-menu';
import { Dropdown, DropdownDivider, DropdownItem, DropdownPopover, DropdownTrigger } from '../base/dropdown/dropdown';
import { Button, Input } from '../ui';
import { useAuth } from '../../context/AuthContext';
import { userService } from '../../services';
import { showProfileUpdateSuccessToast, showProfileUpdateErrorToast } from '../../utils/toast';
import Modal from '../ui/Modal';
import { HugeiconsIcon } from '@hugeicons/react';
import { ArrowDown01Icon, UserEdit01Icon, Logout01Icon } from '@hugeicons/core-free-icons';

const ROLE_LABELS = {
  admin:            'Admin',
  product_manager:  'Product Manager',
  order_manager:    'Order Manager',
  whatsapp_manager: 'WhatsApp Manager',
};

const initialsOf = (name = '', email = '') => {
  const src = (name || email || '?').trim();
  const parts = src.split(/\s+/).filter(Boolean);
  if (parts.length >= 2) return (parts[0][0] + parts[1][0]).toUpperCase();
  return src.slice(0, 2).toUpperCase();
};

export default function ProfileMenu({ compact = false, placement = 'bottom end' }) {
  const { user, roles, logout, checkAuth } = useAuth();
  const [open, setOpen] = useState(false);
  const [editing, setEditing] = useState(false);
  if (!user) return null;

  const name = user.username || user.name || 'Staff';
  const email = user.email || '';
  const primaryRole = (roles || []).includes('admin') ? 'admin' : (roles || [])[0];
  const roleLabel = ROLE_LABELS[primaryRole] || primaryRole || 'Staff';
  const avatarUrl = user.profileImageUrl || null;

  const avatar = (size) => (
    <Avatar size={size} src={avatarUrl || undefined} initials={initialsOf(name, email)} aria-hidden="true" />
  );
  const editProfile = () => { setOpen(false); setEditing(true); };
  const signOut = () => { setOpen(false); logout(); };

  return (
    <>
      <div className="dh-profile">
        <ContextMenuTrigger onOpenChange={(isOpen) => { if (isOpen) setOpen(false); }}>
          <Dropdown isOpen={open} onOpenChange={setOpen}>
            <DropdownTrigger className="dh-profile-btn" title={name} aria-label="Account menu">
              {avatar('md')}
              {!compact && <span className="dh-profile-meta">
                <span className="dh-profile-name">{name}</span>
                <span className="dh-profile-role">{roleLabel}</span>
              </span>}
              {!compact && <span className={`dh-profile-chev${open ? ' is-open' : ''}`}>
                <HugeiconsIcon icon={ArrowDown01Icon} size={15} strokeWidth={2} aria-hidden="true" />
              </span>}
            </DropdownTrigger>
            <DropdownPopover aria-label="Account actions" placement={placement} variant="compact" className="boardui-account-menu" offset={8}>
              <div className="dh-menu-head">
                {avatar('lg')}
                <div className="dh-menu-idty">
                  <span className="dh-menu-name">{name}</span>
                  {email && <span className="dh-menu-email" title={email}>{email}</span>}
                  <span className="dh-menu-rolechip">{roleLabel}</span>
                </div>
              </div>
              <DropdownDivider />
              <DropdownItem onSelect={editProfile}>
                <HugeiconsIcon icon={UserEdit01Icon} size={17} strokeWidth={1.9} aria-hidden="true" />
                Edit profile
              </DropdownItem>
              <DropdownItem className="dh-menu-item--danger" onSelect={signOut}>
                <HugeiconsIcon icon={Logout01Icon} size={17} strokeWidth={1.9} aria-hidden="true" />
                Logout
              </DropdownItem>
            </DropdownPopover>
          </Dropdown>
          <ContextMenu aria-label="Account shortcuts" className="boardui-account-menu"
            onAction={(key) => {
              if (key === 'edit') editProfile();
              if (key === 'logout') signOut();
            }}>
            <ContextMenuItem id="edit">Edit profile</ContextMenuItem>
            <ContextMenuItem id="logout" variant="danger">Logout</ContextMenuItem>
          </ContextMenu>
        </ContextMenuTrigger>
      </div>

      {editing && (
        <EditProfileModal
          user={user}
          onClose={() => setEditing(false)}
          onSaved={async () => { setEditing(false); await checkAuth(); }}
        />
      )}
    </>
  );
}

function EditProfileModal({ user, onClose, onSaved }) {
  const [form, setForm] = useState({ username: user.username || '', email: user.email || '', currentPassword: '', newPassword: '', confirmPassword: '' });
  const [saving, setSaving] = useState(false);
  const [err, setErr] = useState(null);

  const set = (k) => (e) => setForm((f) => ({ ...f, [k]: e.target.value }));

  const save = async () => {
    setErr(null);
    if (!form.username.trim()) { setErr('Name is required.'); return; }
    if (!/^\S+@\S+\.\S+$/.test(form.email.trim())) { setErr('Enter a valid email.'); return; }
    // Password change is optional — only when any password field is filled.
    const changingPw = !!(form.currentPassword || form.newPassword || form.confirmPassword);
    if (changingPw) {
      if (!form.currentPassword || !form.newPassword) { setErr('Enter your current and new password.'); return; }
      if (form.newPassword !== form.confirmPassword) { setErr('New passwords do not match.'); return; }
    }
    setSaving(true);
    try {
      await userService.updateProfile({ username: form.username.trim(), email: form.email.trim() });
      if (changingPw) {
        await userService.updatePassword({
          currentPassword: form.currentPassword,
          newPassword: form.newPassword,
          confirmPassword: form.confirmPassword,
        });
      }
      showProfileUpdateSuccessToast();
      await onSaved();
    } catch (e) {
      const msg = typeof e === 'string' ? e : (e?.message || 'Failed to update profile.');
      setErr(msg);
      showProfileUpdateErrorToast(msg);
    } finally {
      setSaving(false);
    }
  };

  return (
    <Modal
      isOpen
      onClose={saving ? undefined : onClose}
      title="Edit profile"
      size="sm"
      footer={
        <div style={{ display: 'flex', gap: 10, justifyContent: 'flex-end' }}>
          <Button variant="secondary" onClick={onClose} disabled={saving}>Cancel</Button>
          <Button variant="primary" onClick={save} disabled={saving}>
            {saving ? 'Saving…' : 'Save changes'}
          </Button>
        </div>
      }
    >
      <div className="dh-editform">
        <Input label="Name" value={form.username} onChange={set('username')} placeholder="Your name" autoFocus />
        <Input label="Email" type="email" value={form.email} onChange={set('email')} placeholder="you@example.com" />
        <div className="dh-field-lbl" style={{ marginTop: 6 }}>Change password <span style={{ fontWeight: 400, opacity: 0.7 }}>(optional)</span></div>
        <Input label="Current password" type="password" autoComplete="current-password" value={form.currentPassword} onChange={set('currentPassword')} />
        <Input label="New password" type="password" autoComplete="new-password" value={form.newPassword} onChange={set('newPassword')} />
        <Input label="Confirm new password" type="password" autoComplete="new-password" value={form.confirmPassword} onChange={set('confirmPassword')} />
        {err && <div className="dh-field-err">{err}</div>}
      </div>
    </Modal>
  );
}
