import { test } from 'node:test'
import assert from 'node:assert/strict'
import { Collection, type Guild } from 'discord.js'
import type { Pool } from 'pg'
import type { Store } from '../src/types'
import { createMajesticSync } from '../src/services/majesticSync'
import { fetchMembers } from '../src/services/majesticClient'

test('a temporary Majestic roster HTTP 500 is retried once before returning the complete roster', async t => {
	const roster = { total: 1, items: [{ id: 1, login: 'Test Name', rankId: 1, rankName: 'Main' }] }
	const request = t.mock.fn<typeof fetch>(async () => Response.json({ code: 200, status: true, result: roster }))
	request.mock.mockImplementationOnce(async () => new Response(null, { status: 500 }))
	const config = { sessionId: 'test', server: 'RU1', characterId: '1' }

	assert.deepEqual(await fetchMembers(config, request), roster)
	assert.equal(request.mock.callCount(), 2)
})

test('automatic Majestic sync writes one final audit entry on success and failure', async () => {
	for (const failed of [false, true]) {
		const audits: { action: string; details: Record<string, unknown> }[] = []
		const pool = { query: async () => ({ rows: [] }) } as unknown as Pool
		const store = {
			getSetting: (key: string) => key === 'MAJESTIC_AUTO_NICKNAMES' ? true : [],
			roleIds: () => [],
			audit: async (_actor: unknown, action: string, _target: string, details: Record<string, unknown>) => { audits.push({ action, details }) }
		} as unknown as Store
		const guild = { id: 'guild', roles: { fetch: async () => new Collection() }, members: { fetch: async () => new Collection() } } as unknown as Guild
		const errors: unknown[] = []
		const sync = createMajesticSync({ pool, store, env: {}, logger: { error: (_message, details) => { errors.push(details) } }, readFamily: async () => {
			if (failed) throw new Error('Family unavailable')
			return { total: 1, items: [{ id: 1, login: 'Test Name', rankId: 1, rankName: 'Main' }] }
		} })
		await sync.autoNicknames(guild)
		await sync.wait(guild)
		assert.deepEqual(audits.map(entry => entry.action), ['majestic.sync'])
		assert.equal(audits[0].details.status, failed ? 'failed' : 'completed')
		assert.equal(typeof audits[0].details.runId, 'string')
		assert.equal(errors.length, failed ? 1 : 0)
		if (failed) assert.match(JSON.stringify(errors[0]), /Family unavailable/)
	}
})
