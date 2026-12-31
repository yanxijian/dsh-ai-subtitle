import test from 'node:test'
import assert from 'node:assert/strict'

import { applySpeakerNames, speakerDisplayName } from '../src/speakers.js'

const sidecar = {
  clusters: [{ id: 0, speaker: 'S0' }, { id: 1, speaker: 'S1' }],
  turns: [{ cluster: 0, speaker: 'S0' }],
  fragments: [{ cluster: 0, speaker: 'S0' }, { cluster: 1, speaker: 'S1' }],
}

test('applies manual names to clusters, turns and fragments', () => {
  const next = applySpeakerNames(sidecar, { 0: ' 女皇 ', 1: '道化' })
  assert.equal(next.clusters[0].name, '女皇')
  assert.equal(next.turns[0].displayName, '女皇')
  assert.equal(next.fragments[0].displayName, '女皇')
  assert.equal(next.fragments[1].displayName, '道化')
  assert.deepEqual(next.names, { 0: '女皇', 1: '道化' })
  assert.equal(sidecar.clusters[0].name, undefined)
})

test('empty names clear old display names', () => {
  const named = applySpeakerNames(sidecar, { 0: '女皇', 1: '道化' })
  const cleared = applySpeakerNames(named, { 0: '', 1: '   ' })
  assert.equal(cleared.clusters[0].name, undefined)
  assert.equal(cleared.fragments[0].displayName, undefined)
  assert.deepEqual(cleared.names, {})
  assert.equal(speakerDisplayName(cleared.fragments[0]), 'S0')
})

test('display name prefers manual names and falls back to anonymous labels', () => {
  assert.equal(speakerDisplayName({ speaker: 'S2', displayName: '女皇' }), '女皇')
  assert.equal(speakerDisplayName({ speaker: 'S2' }), 'S2')
  assert.equal(speakerDisplayName({}), '')
})
