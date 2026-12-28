import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createStartTickets } from '../src/renderer/tabs/mixer/domain/startTickets.js'

test('a start counts until it is dropped', () => {
  const starts = createStartTickets()
  const first = starts.take('rain')
  assert.equal(starts.holds('rain', first), true)
  assert.equal(starts.running('rain'), true)
  starts.drop('rain')
  assert.equal(starts.holds('rain', first), false)
  assert.equal(starts.running('rain'), false)
})

test('a newer start of the same sound replaces the older one only', () => {
  const starts = createStartTickets()
  const rain = starts.take('rain')
  const wind = starts.take('wind')
  const again = starts.take('rain')
  assert.equal(starts.holds('rain', rain), false)
  assert.equal(starts.holds('rain', again), true)
  assert.equal(starts.holds('wind', wind), true)
})

test('an old ticket stays dead after a drop and a new start', () => {
  const starts = createStartTickets()
  const old = starts.take('rain')
  starts.drop('rain')
  starts.take('rain')
  assert.equal(starts.holds('rain', old), false)
})
