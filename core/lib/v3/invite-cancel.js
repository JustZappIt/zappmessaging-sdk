'use strict'

/**
 * Telling an invitee its group invite was cancelled (W13, plan n "SDK gap").
 *
 * cancelInvite is a removal of someone pending (group-admin.js): the group
 * re-keys, and the invitee gets no re-key. Before, it was never told, so it
 * could still accept the invite from Requests and land on an epoch the group
 * had left, where no message ever arrives.
 *
 * Owner: the removal leaves `state.cancelNotices[invitee] = { epoch, ... }`,
 * the epoch the invite was cancelled at, saved with the removal. Each
 * distribute() (after the removal, at start, after each mailbox drain)
 * deposits a sealed `{ v: 3, t: 'group-cancel', conv, epoch, ts }` to those
 * due, and forgets one once the mailbox took it (the invite went before it,
 * so the notice outlives the invite there), or after MAX_RESENDS failures,
 * backing off like a re-key. Inviting the same person again forgets it.
 *
 * Invitee, for the owner's notice only (the app isn't asked):
 *  - a held invite (deletion.js) of that epoch or older stays listed with
 *    `cancelled: true`, 'invite-cancelled' is emitted, and acceptPending
 *    throws 'v3: invite cancelled' (code 'invite-cancelled');
 *  - a group already opened from the invite (opened before the notice came)
 *    has moved on without us: it closes as removed, 'removed' with reason
 *    'invite-cancelled'. Online with the group, the owner's removal record
 *    may close it first ('removed' with no reason): the same state.
 * A newer invite (invited again since) is never touched.
 */

const { TYPES: INVITE } = require('./invites')

/** Owner: send the cancel notices due. Returns true if the state changed. */
async function notifyCancelled (admin, state, now) {
  const m = admin.m
  let changed = false
  for (const [member, w] of Object.entries(state.cancelNotices)) {
    if (w.due > now) continue
    let deposited = false
    try {
      deposited = (await m._deposit(member, { v: 3, t: INVITE.CANCEL, ts: now, conv: state.id, epoch: w.epoch })) !== false
    } catch (err) {
      m.emit('warning', err)
    }
    if (deposited || ++w.sent >= admin.maxResends) {
      delete state.cancelNotices[member]
    } else {
      w.delay = Math.min(Math.max(w.delay * 2, admin.resendMinMs), admin.resendMaxMs)
      w.due = now + w.delay
    }
    changed = true
  }
  return changed
}

/** Invitee: a `group-cancel` from the mailbox. Returns true when done with the entry. */
async function onCancelled (admin, sender, cancel) {
  const m = admin.m
  const state = m.states.get(cancel.conv)
  if (!state) return m.deletion.cancelHeld(sender, cancel)
  await admin._serial(state.id, async () => {
    if (state.kind !== 'group' || state.isOwner() || state.removed || state.deleted) return
    if (sender !== state.owner || state.epoch > cancel.epoch) return
    await m._removedSelf(state, { reason: 'invite-cancelled' })
  })
  return true
}

module.exports = { notifyCancelled, onCancelled }
