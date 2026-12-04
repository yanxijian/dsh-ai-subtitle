import { describe, it } from 'node:test'
import assert from 'node:assert/strict'

import { fallbackRejection, rejectRequest } from '../src/admission.js'

describe('fallbackRejection', () => {
  it('refuses a cross-site browser request', () => {
    assert.equal(fallbackRejection({ 'sec-fetch-site': 'cross-site' }), 403)
  })

  it('allows a same-origin request', () => {
    assert.equal(fallbackRejection({ 'sec-fetch-site': 'same-origin' }), undefined)
  })

  it('refuses a foreign Origin', () => {
    assert.equal(fallbackRejection({ origin: 'https://evil.example', host: '127.0.0.1:3000' }), 403)
  })

  it('allows an Origin that matches the Host', () => {
    assert.equal(fallbackRejection({ origin: 'http://127.0.0.1:3000', host: '127.0.0.1:3000' }), undefined)
  })

  it('refuses a malformed Origin', () => {
    assert.equal(fallbackRejection({ origin: 'not a url', host: '127.0.0.1:3000' }), 403)
  })

  it('reads Headers objects as well as plain records', () => {
    const headers = new Headers({ 'sec-fetch-site': 'cross-site' })
    assert.equal(fallbackRejection(headers), 403)
  })

  it('allows a request without headers', () => {
    assert.equal(fallbackRejection(undefined), undefined)
  })
})

describe('rejectRequest', () => {
  it('honours the host admission rejection', () => {
    const connection = { requestRejection: () => 401 }
    assert.equal(rejectRequest(connection, { headers: {} }), 401)
  })

  it('allows what the host admits', () => {
    const connection = { requestRejection: () => undefined }
    assert.equal(rejectRequest(connection, { headers: { 'sec-fetch-site': 'cross-site' } }), null)
  })

  it('fails closed when the host check throws', () => {
    const connection = {
      requestRejection: () => {
        throw new Error('boom')
      },
    }
    assert.equal(rejectRequest(connection, { headers: {} }), 403)
  })

  it('falls back to header checks without a connection service', () => {
    assert.equal(rejectRequest(undefined, { headers: { 'sec-fetch-site': 'cross-site' } }), 403)
    assert.equal(rejectRequest(undefined, { headers: { 'sec-fetch-site': 'same-origin' } }), null)
  })
})
