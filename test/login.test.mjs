import assert from 'node:assert/strict'
import http from 'node:http'
import { test } from 'node:test'
// eslint-disable-next-line n/no-unpublished-import -- tests run against the build output
import { NvxProtocolSession } from '../dist/protocol.js'

const PASSWORD = 'secret'

async function setup(t, overrides = {}) {
	const device = { logins: 0, valid: new Set(), denied: new Set(), loginStatus: 200, dropLogin: false, ...overrides }
	const server = http.createServer((req, res) => {
		let body = ''
		req.on('data', (chunk) => (body += chunk))
		req.on('end', () => {
			if (req.url === '/userlogin.html') {
				if (req.method === 'GET') return res.end('<html>')
				device.logins++
				if (device.dropLogin) return req.socket.destroy()
				const token = `t${device.logins}`
				if (body.endsWith(`passwd=${PASSWORD}`)) device.valid.add(token)
				// Like the real login page, a refused login can still answer 200 with a cookie
				res.writeHead(device.loginStatus, { 'Set-Cookie': `AuthByPasswd=${token}; path=/` })
				return res.end()
			}
			const token = /AuthByPasswd=(\w+)/.exec(req.headers.cookie ?? '')?.[1]
			const ok = device.valid.has(token) && !device.denied.has(req.url)
			res.writeHead(ok ? 200 : 401)
			res.end(ok ? '{"Device":{"DeviceInfo":{"Model":"DM-NVX-360"}}}' : '')
		})
	})
	await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
	const session = new NvxProtocolSession()
	t.after(() => {
		session.reset()
		server.closeAllConnections()
		server.close()
	})
	const options = (password = PASSWORD) => ({
		host: '127.0.0.1',
		protocol: 'http',
		port: server.address().port,
		authenticated: true,
		username: 'admin',
		password,
		timeoutMs: 1000,
		allowSelfSigned: true,
	})
	return { device, session, options }
}

const poll = async (session, options) => session.readEndpoint(options, { sourceAliases: '' })

test('a refused login is submitted once, however often the endpoint is polled', async (t) => {
	const { device, session, options } = await setup(t)
	for (let i = 0; i < 5; i++) await assert.rejects(poll(session, options('wrong')), /Login not accepted/)
	assert.equal(device.logins, 1)
})

test('a login refused with an error status is submitted once', async (t) => {
	const { device, session, options } = await setup(t, { loginStatus: 403 })
	for (let i = 0; i < 5; i++) await assert.rejects(poll(session, options('wrong')), /HTTP 403/)
	assert.equal(device.logins, 1)
})

test('saving the settings allows a new login', async (t) => {
	const { device, session, options } = await setup(t)
	await assert.rejects(poll(session, options('wrong')))
	session.reset()
	assert.equal((await poll(session, options())).model, 'DM-NVX-360')
	assert.equal(device.logins, 2)
})

test('a good login is reused, and renewed once when it expires', async (t) => {
	const { device, session, options } = await setup(t)
	await poll(session, options())
	await poll(session, options())
	assert.equal(device.logins, 1)
	device.valid.clear()
	assert.equal((await poll(session, options())).model, 'DM-NVX-360')
	assert.equal(device.logins, 2)
})

test('an object the account may not read does not cause repeated logins', async (t) => {
	const { device, session, options } = await setup(t, { denied: new Set(['/Device/DeviceInfo', '/Device/Usb']) })
	for (let i = 0; i < 5; i++) await poll(session, options())
	assert.ok(device.logins <= 3, `${device.logins} logins`)
	const settled = device.logins
	for (let i = 0; i < 5; i++) await poll(session, options())
	assert.equal(device.logins, settled)
})

test('parallel requests share one login', async (t) => {
	const { device, session, options } = await setup(t)
	await Promise.all(Array.from({ length: 6 }, async () => session.cresNextGet(options(), '/Device/DeviceInfo')))
	assert.equal(device.logins, 1)
	device.valid.clear()
	await Promise.all(Array.from({ length: 6 }, async () => session.cresNextGet(options(), '/Device/DeviceInfo')))
	assert.equal(device.logins, 2)
})

test('an unanswered login waits before it is tried again', async (t) => {
	const { device, session, options } = await setup(t, { dropLogin: true })
	for (let i = 0; i < 5; i++) await assert.rejects(poll(session, options()))
	assert.equal(device.logins, 1)
})

test('no login is ever submitted without a password', async () => {
	const session = new NvxProtocolSession()
	const attempts = []
	session.readEndpoint = async (options) => {
		attempts.push(options.authenticated)
		throw new Error('unreachable')
	}
	for (const authMode of ['auto', 'https-login']) {
		await assert.rejects(session.fetchEndpoint('127.0.0.1', { authMode }, {}))
	}
	assert.deepEqual(attempts, [false, false])
})
