import http from 'node:http'
import https from 'node:https'
import { URL } from 'node:url'
import type { DefaultRouteMode, ModuleConfig, ModuleSecrets } from './config.js'

export type SignalKind = 'video' | 'audio' | 'usb'

export interface RequestOptions {
	host: string
	protocol: 'http' | 'https'
	port: number
	authenticated: boolean
	username: string
	password: string
	timeoutMs: number
	allowSelfSigned: boolean
}

export interface NvxSource {
	id: string
	label: string
	sessionName: string
	host: string
	multicastAddress: string
	rtspUri: string
	status: string
	syncDetected: boolean | undefined
	bitrate: number | undefined
}

export interface NvxInput {
	id: string
	value: string
	label: string
	portType: string
	syncDetected: boolean | undefined
}

export interface NvxRoute {
	name: string
	uniqueId: string
	videoSource: string
	audioSource: string
	usbSource: string
	automaticStreamRoutingEnabled: boolean | undefined
}

export interface NvxEndpoint {
	host: string
	protocol: 'http' | 'https'
	port: number
	authenticated: boolean
	label: string
	model: string
	serial: string
	firmware: string
	deviceMode: string
	usbMode: string
	videoSource: string
	activeVideoSource: string
	transmitBitrate: number | undefined
	isEncoder: boolean
	isDecoder: boolean
	inputs: NvxInput[]
	routes: NvxRoute[]
	sources: NvxSource[]
	usbFollowsVideo: boolean | undefined
	secondaryAudioFollowsVideo: boolean | undefined
	lastStatus: string
}

export interface DiscoveryResult {
	endpoints: NvxEndpoint[]
	errors: string[]
}

export interface CresNextResult {
	statusCode: number
	body: unknown
	rawBody: string
}

interface Cookie {
	name: string
	value: string
}

interface SessionState {
	cookies: Cookie[]
	/** Login already running for this endpoint, shared so parallel requests never submit the password twice */
	login?: Promise<void>
	/** A login was submitted and no request has succeeded since, so it must not be submitted again */
	loginUnconfirmed: boolean
	/** The endpoint answered 401 since the last login */
	unauthorized: boolean
	/** Earliest time to try again after a login the endpoint did not answer */
	loginRetryAt: number
	/** Set once the endpoint refuses the login; cleared only by reset() */
	loginError?: string
	/** Paths the endpoint refuses even straight after a good login */
	deniedPaths: Set<string>
	httpAgent: http.Agent
	httpsAgent: https.Agent
}

const LOGIN_TIMEOUT_MS = 5000
const LOGIN_RETRY_MS = 60_000

type Dictionary = Record<string, unknown>

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

function isRecord(value: unknown): value is Dictionary {
	return !!value && typeof value === 'object' && !Array.isArray(value)
}

function stringValue(value: unknown): string {
	return typeof value === 'string' ? value : ''
}

function booleanValue(value: unknown): boolean | undefined {
	if (typeof value === 'boolean') return value
	if (value === 'true') return true
	if (value === 'false') return false
	return undefined
}

function numberValue(value: unknown, fallback: number): number {
	const parsed = Number(value)
	return Number.isFinite(parsed) ? parsed : fallback
}

function encodeCookie(cookies: Cookie[]): string {
	return cookies.map((cookie) => `${cookie.name}=${cookie.value}`).join('; ')
}

function mergeCookies(existing: Cookie[], headers: http.IncomingHttpHeaders): Cookie[] {
	const next = new Map(existing.map((cookie) => [cookie.name, cookie.value]))
	for (const raw of headers['set-cookie'] ?? []) {
		const [pair] = raw.split(';', 1)
		const eq = pair.indexOf('=')
		if (eq > 0) next.set(pair.slice(0, eq), pair.slice(eq + 1))
	}
	return [...next.entries()].map(([name, value]) => ({ name, value }))
}

function sessionKey(options: RequestOptions): string {
	return [
		options.protocol,
		options.host,
		options.port,
		options.authenticated ? 'auth' : 'no-auth',
		options.username,
		options.allowSelfSigned ? 'self-signed' : 'strict',
	].join('|')
}

export class NvxProtocolSession {
	private readonly sessions = new Map<string, SessionState>()

	reset(): void {
		for (const session of this.sessions.values()) {
			session.httpAgent.destroy()
			session.httpsAgent.destroy()
		}
		this.sessions.clear()
	}

	async cresNextGet(options: RequestOptions, path: string): Promise<CresNextResult> {
		const { result } = await this.requestWithAuth(options, 'GET', normalizePath(path))
		if (result.statusCode < 200 || result.statusCode >= 300) {
			throw new Error(`GET ${path} failed with HTTP ${result.statusCode}`)
		}
		return result
	}

	async cresNextPost(options: RequestOptions, path: string, payload: unknown): Promise<CresNextResult> {
		const { result } = await this.requestWithAuth(options, 'POST', normalizePath(path), JSON.stringify(payload))
		if (result.statusCode < 200 || result.statusCode >= 300) {
			throw new Error(`POST ${path} failed with HTTP ${result.statusCode}`)
		}
		validateActions(result.body)
		return result
	}

	async fetchEndpoint(
		host: string,
		config: ModuleConfig,
		secrets: ModuleSecrets,
		timeoutOverride?: number,
	): Promise<NvxEndpoint> {
		const errors: string[] = []
		for (const options of getCandidateOptions(host, config, secrets, timeoutOverride)) {
			try {
				return await this.readEndpoint(options, config)
			} catch (error) {
				errors.push(
					`${options.protocol}${options.authenticated ? '+auth' : ''}: ${error instanceof Error ? error.message : String(error)}`,
				)
			}
		}
		throw new Error(errors.join(' | '))
	}

	async discoverEndpoints(config: ModuleConfig, secrets: ModuleSecrets): Promise<DiscoveryResult> {
		const knownHosts = parseKnownHosts(config.knownEndpoints || '')
		const hosts =
			config.mode === 'endpoint'
				? [(config.endpointHost || '').trim()].filter(Boolean)
				: knownHosts.length > 0
					? knownHosts
					: expandCidr(config.discoverySubnet || '', 1024)
		const concurrency = Math.max(1, Math.min(64, numberValue(config.scanConcurrency, 16)))
		const timeoutMs = numberValue(config.scanTimeoutMs, 1200)
		const endpoints: NvxEndpoint[] = []
		const errors: string[] = []
		let index = 0

		async function worker(session: NvxProtocolSession): Promise<void> {
			for (;;) {
				const host = hosts[index++]
				if (!host) return
				try {
					endpoints.push(await session.fetchEndpoint(host, config, secrets, timeoutMs))
				} catch (error) {
					errors.push(`${host}: ${error instanceof Error ? error.message : String(error)}`)
				}
			}
		}

		await Promise.all(Array.from({ length: Math.min(concurrency, hosts.length) }, async () => worker(this)))
		endpoints.sort((a, b) => a.host.localeCompare(b.host, undefined, { numeric: true }))
		return { endpoints, errors }
	}

	private getSession(options: RequestOptions): SessionState {
		const key = sessionKey(options)
		const existing = this.sessions.get(key)
		if (existing) return existing

		const session: SessionState = {
			cookies: [],
			loginUnconfirmed: false,
			unauthorized: false,
			loginRetryAt: 0,
			deniedPaths: new Set(),
			httpAgent: new http.Agent({ keepAlive: true }),
			httpsAgent: new https.Agent({ keepAlive: true, rejectUnauthorized: !options.allowSelfSigned }),
		}
		this.sessions.set(key, session)
		return session
	}

	getAgent(options: RequestOptions): http.Agent | https.Agent {
		const session = this.getSession(options)
		return options.protocol === 'https' ? session.httpsAgent : session.httpAgent
	}

	/**
	 * DM NVX endpoints lock the account or block the client address after a few bad logins, so a login is only
	 * submitted when the previous one is known to have worked.
	 */
	private async authenticate(options: RequestOptions): Promise<void> {
		const session = this.getSession(options)
		if (session.login) return session.login
		if (session.loginError) throw new Error(session.loginError)
		if (session.loginUnconfirmed) throw this.rejectLogin(session)
		if (Date.now() < session.loginRetryAt) throw new Error('Login was not answered, waiting before trying again')

		const login = this.submitLogin(options, session).finally(() => {
			if (session.login === login) delete session.login
		})
		session.login = login
		return login
	}

	private async submitLogin(options: RequestOptions, session: SessionState): Promise<void> {
		// Subnet scans use a short timeout, which could abandon a good login half way through
		const loginOptions = { ...options, timeoutMs: Math.max(options.timeoutMs, LOGIN_TIMEOUT_MS) }
		const loginPage = await request(this, loginOptions, 'GET', '/userlogin.html')

		const form = `login=${encodeURIComponent(options.username)}&&passwd=${encodeURIComponent(options.password)}`
		session.loginRetryAt = Date.now() + LOGIN_RETRY_MS
		const login = await request(
			this,
			loginOptions,
			'POST',
			'/userlogin.html',
			form,
			loginPage.cookies,
			'application/x-www-form-urlencoded',
		)
		const { statusCode } = login.result
		if (statusCode >= 500) throw new Error(`Login failed with HTTP ${statusCode}`)
		if (![200, 302].includes(statusCode)) throw this.rejectLogin(session, `HTTP ${statusCode}`)

		session.loginRetryAt = 0
		session.loginUnconfirmed = true
		session.unauthorized = false
		session.cookies = login.cookies
	}

	private rejectLogin(session: SessionState, detail = 'HTTP 401'): Error {
		session.loginError = `Login not accepted (${detail}). Stopped trying to avoid locking the account. Check the username and password, then save the connection settings to try again`
		return new Error(session.loginError)
	}

	private async requestWithAuth(
		options: RequestOptions,
		method: 'GET' | 'POST',
		path: string,
		body?: string,
		contentType = 'application/json',
	): Promise<{ result: CresNextResult; cookies: Cookie[] }> {
		if (!options.authenticated) return request(this, options, method, path, body, [], contentType)

		const session = this.getSession(options)
		if (session.loginError) throw new Error(session.loginError)
		if (session.login || session.cookies.length === 0) await this.authenticate(options)

		const sentCookies = session.cookies
		let response = await request(this, options, method, path, body, sentCookies, contentType)
		if (response.result.statusCode === 401 && !session.deniedPaths.has(path)) {
			// Another request may have renewed the login while this one was in flight
			if (session.cookies === sentCookies && !session.loginUnconfirmed) await this.authenticate(options)
			else if (session.login) await session.login
			if (session.cookies !== sentCookies) {
				response = await request(this, options, method, path, body, session.cookies, contentType)
				if (response.result.statusCode === 401) session.deniedPaths.add(path)
			}
		}

		if (response.result.statusCode === 401) session.unauthorized = true
		if (response.result.statusCode >= 200 && response.result.statusCode < 300) {
			session.loginUnconfirmed = false
			session.cookies = response.cookies
		}
		return response
	}

	private async safeGetWithCookies(options: RequestOptions, path: string): Promise<{ body: unknown }> {
		try {
			const response = await this.requestWithAuth(options, 'GET', path)
			if (response.result.statusCode < 200 || response.result.statusCode >= 300) {
				return { body: undefined }
			}
			return { body: response.result.body }
		} catch {
			return { body: undefined }
		}
	}

	private async readEndpoint(options: RequestOptions, config: ModuleConfig): Promise<NvxEndpoint> {
		const deviceInfoResult = await this.safeGetWithCookies(options, '/Device/DeviceInfo')
		const usbResult = await this.safeGetWithCookies(options, '/Device/Usb')
		const avioResult = await this.safeGetWithCookies(options, '/Device/AudioVideoInputOutput')
		const avRoutingResult = await this.safeGetWithCookies(options, '/Device/AvRouting')
		const deviceSpecificResult = await this.safeGetWithCookies(options, '/Device/DeviceSpecific')
		const discoveredStreamsResult = await this.safeGetWithCookies(options, '/Device/DiscoveredStreams')
		const xioSubscriptionResult = await this.safeGetWithCookies(options, '/Device/XioSubscription')
		const streamTransmitResult = await this.safeGetWithCookies(options, '/Device/StreamTransmit')

		if (options.authenticated) {
			const session = this.getSession(options)
			if (session.loginUnconfirmed && session.unauthorized) this.rejectLogin(session)
			if (session.loginError) throw new Error(session.loginError)
		}

		return parseEndpoint(options, config, {
			deviceInfo: deviceInfoResult.body,
			usb: usbResult.body,
			avio: avioResult.body,
			avRouting: avRoutingResult.body,
			deviceSpecific: deviceSpecificResult.body,
			discoveredStreams: discoveredStreamsResult.body,
			xioSubscription: xioSubscriptionResult.body,
			streamTransmit: streamTransmitResult.body,
		})
	}
}

async function request(
	session: NvxProtocolSession,
	options: RequestOptions,
	method: 'GET' | 'POST',
	path: string,
	body?: string,
	cookies: Cookie[] = [],
	contentType = 'application/json',
): Promise<{ result: CresNextResult; cookies: Cookie[] }> {
	const url = new URL(`${options.protocol}://${options.host}:${options.port}${path}`)
	const headers: Record<string, string | number> = {
		Referer: `${options.protocol}://${options.host}/`,
		Origin: `${options.protocol}://${options.host}`,
	}

	if (cookies.length > 0) headers.Cookie = encodeCookie(cookies)
	if (body !== undefined) {
		headers['Content-Type'] = contentType
		headers['Content-Length'] = Buffer.byteLength(body)
	}

	return new Promise((resolve, reject) => {
		const transport = options.protocol === 'https' ? https : http
		const req = transport.request(
			url,
			{
				method,
				headers,
				agent: session.getAgent(options),
				timeout: options.timeoutMs,
			},
			(res) => {
				const chunks: Buffer[] = []
				res.on('data', (chunk: Buffer) => chunks.push(chunk))
				res.on('end', () => {
					const rawBody = Buffer.concat(chunks).toString('utf8')
					let parsed: unknown = rawBody
					if (rawBody.trim()) {
						try {
							parsed = JSON.parse(rawBody)
						} catch {
							parsed = rawBody
						}
					}

					resolve({
						result: {
							statusCode: res.statusCode ?? 0,
							body: parsed,
							rawBody,
						},
						cookies: mergeCookies(cookies, res.headers),
					})
				})
			},
		)

		req.on('timeout', () => {
			req.destroy(new Error(`Request timed out after ${options.timeoutMs} ms`))
		})
		req.on('error', reject)
		if (body !== undefined) req.write(body)
		req.end()
	})
}

const defaultProtocolSession = new NvxProtocolSession()

export async function cresNextGet(options: RequestOptions, path: string): Promise<CresNextResult> {
	return defaultProtocolSession.cresNextGet(options, path)
}

export async function cresNextPost(options: RequestOptions, path: string, payload: unknown): Promise<CresNextResult> {
	return defaultProtocolSession.cresNextPost(options, path, payload)
}

function validateActions(body: unknown): void {
	if (!isRecord(body) || !Array.isArray(body.Actions)) return
	const failures: string[] = []
	for (const action of body.Actions) {
		if (!isRecord(action) || !Array.isArray(action.Results)) continue
		for (const result of action.Results) {
			if (!isRecord(result)) continue
			const statusId = Number(result.StatusId)
			if (Number.isFinite(statusId) && statusId < 0) {
				failures.push(
					`${stringValue(result.Path) || stringValue(result.Property) || 'Property'}: ${stringValue(result.StatusInfo) || statusId}`,
				)
			}
		}
	}
	if (failures.length > 0) throw new Error(failures.join('; '))
}

function normalizePath(path: string): string {
	const trimmed = path.trim()
	if (!trimmed) return '/Device'
	return trimmed.startsWith('/') ? trimmed : `/${trimmed}`
}

function makeOptions(
	host: string,
	protocol: 'http' | 'https',
	authenticated: boolean,
	config: ModuleConfig,
	secrets: ModuleSecrets,
	timeoutOverride?: number,
): RequestOptions {
	return {
		host,
		protocol,
		port: protocol === 'https' ? numberValue(config.httpsPort, 443) : numberValue(config.httpPort, 80),
		authenticated,
		username: config.username || 'admin',
		password: secrets.password ?? '',
		timeoutMs: timeoutOverride ?? numberValue(config.requestTimeoutMs, 5000),
		allowSelfSigned: config.allowSelfSigned !== false,
	}
}

function getCandidateOptions(
	host: string,
	config: ModuleConfig,
	secrets: ModuleSecrets,
	timeoutOverride?: number,
): RequestOptions[] {
	const mode = config.authMode
	if (mode === 'https-login' && !secrets.password) throw new Error('A password is required for HTTPS login')
	if (mode === 'https-login') return [makeOptions(host, 'https', true, config, secrets, timeoutOverride)]
	if (mode === 'http-no-auth') return [makeOptions(host, 'http', false, config, secrets, timeoutOverride)]
	if (!secrets.password) {
		// Never submit a login without a password: on a subnet scan that locks the account on every endpoint
		return [
			makeOptions(host, 'http', false, config, secrets, timeoutOverride),
			makeOptions(host, 'https', false, config, secrets, timeoutOverride),
		]
	}
	return [
		makeOptions(host, 'https', true, config, secrets, timeoutOverride),
		makeOptions(host, 'http', false, config, secrets, timeoutOverride),
		makeOptions(host, 'https', false, config, secrets, timeoutOverride),
	]
}

export async function fetchEndpoint(
	host: string,
	config: ModuleConfig,
	secrets: ModuleSecrets,
	timeoutOverride?: number,
): Promise<NvxEndpoint> {
	return defaultProtocolSession.fetchEndpoint(host, config, secrets, timeoutOverride)
}

function parseEndpoint(
	options: RequestOptions,
	config: ModuleConfig,
	responses: {
		deviceInfo?: unknown
		usb?: unknown
		avio?: unknown
		avRouting?: unknown
		deviceSpecific?: unknown
		discoveredStreams?: unknown
		xioSubscription?: unknown
		streamTransmit?: unknown
	},
): NvxEndpoint {
	const { deviceInfo, usb, avio, avRouting, deviceSpecific, discoveredStreams, xioSubscription, streamTransmit } =
		responses
	if (
		deviceInfo === undefined &&
		usb === undefined &&
		avio === undefined &&
		avRouting === undefined &&
		deviceSpecific === undefined &&
		discoveredStreams === undefined &&
		xioSubscription === undefined &&
		streamTransmit === undefined
	) {
		throw new Error('No DM NVX API objects returned')
	}

	const routes = parseRoutes(avRouting)
	const discovered = parseDiscoveredStreams(discoveredStreams, options.host, config.sourceAliases)
	const subscribed = parseXioSubscriptions(xioSubscription, options.host, config.sourceAliases)
	const transmitted = parseStreamTransmit(streamTransmit, options.host, config.sourceAliases)
	const sources = mergeSources([...discovered, ...subscribed, ...transmitted])
	const inputs = parseInputs(avio)
	const info = findDeviceInfo(deviceInfo)
	const usbPort = findPrimaryUsbPort(usb)
	const specific = findDeviceSpecific(deviceSpecific)
	const routeControl = findRouteControl(avRouting)
	const label = readEndpointLabel(info, options.host)
	const deviceMode = stringValue(specific.DeviceMode)
	const modeIsTransmitter = /^(transmitter|encoder)$/i.test(deviceMode)
	const modeIsReceiver = /^(receiver|decoder)$/i.test(deviceMode)
	const fallbackEncoder = sources.some((source) => source.host === options.host) || /E\d|encoder/i.test(label)
	const fallbackDecoder = routes.length > 0 || /D\d|decoder/i.test(label)

	return {
		host: options.host,
		protocol: options.protocol,
		port: options.port,
		authenticated: options.authenticated,
		label,
		model: stringValue(info.Model) || stringValue(info.ModelName) || stringValue(info.ProductName),
		serial: stringValue(info.SerialNumber) || stringValue(info.Serial),
		firmware: stringValue(info.FirmwareVersion) || stringValue(info.Version),
		deviceMode,
		usbMode: stringValue(usbPort.Mode),
		videoSource: stringValue(specific.VideoSource),
		activeVideoSource: stringValue(specific.ActiveVideoSource),
		transmitBitrate: sources.find((source) => source.host === options.host)?.bitrate,
		isEncoder: deviceMode ? modeIsTransmitter : fallbackEncoder,
		isDecoder: deviceMode ? modeIsReceiver : fallbackDecoder,
		inputs,
		routes,
		sources,
		usbFollowsVideo: booleanValue(routeControl.IsUsbFollowsVideoEnabled),
		secondaryAudioFollowsVideo: booleanValue(routeControl.IsSecondaryAudioFollowsVideoEnabled),
		lastStatus: 'OK',
	}
}

function findPrimaryUsbPort(value: unknown): Dictionary {
	const device = isRecord(value) ? value.Device : undefined
	const usb = isRecord(device) ? device.Usb : undefined
	const ports = isRecord(usb) ? usb.UsbPorts : undefined
	if (!Array.isArray(ports)) return {}
	return ports.find(isRecord) ?? {}
}

function parseInputs(value: unknown): NvxInput[] {
	const device = isRecord(value) ? value.Device : undefined
	const avio = isRecord(device) ? device.AudioVideoInputOutput : undefined
	const inputs = isRecord(avio) ? avio.Inputs : undefined
	if (!Array.isArray(inputs)) return []

	return inputs.filter(isRecord).map((input, index) => {
		const port = Array.isArray(input.Ports) ? input.Ports.find(isRecord) : undefined
		const hdmi = isRecord(port?.Hdmi) ? port.Hdmi : undefined
		const value = `Input${index + 1}`
		return {
			id: stringValue(input.Name) || `input${index}`,
			value,
			label: stringValue(hdmi?.Name) || value,
			portType: stringValue(port?.PortType),
			syncDetected: booleanValue(port?.IsSyncDetected),
		}
	})
}

function findDeviceInfo(value: unknown): Dictionary {
	const device = isRecord(value) ? value.Device : undefined
	const info = isRecord(device) ? device.DeviceInfo : undefined
	return isRecord(info) ? info : {}
}

function findRouteControl(value: unknown): Dictionary {
	const device = isRecord(value) ? value.Device : undefined
	const routing = isRecord(device) ? device.AvRouting : undefined
	const control = isRecord(routing) ? routing.RouteControl : undefined
	return isRecord(control) ? control : {}
}

function findDeviceSpecific(value: unknown): Dictionary {
	const device = isRecord(value) ? value.Device : undefined
	const specific = isRecord(device) ? device.DeviceSpecific : undefined
	return isRecord(specific) ? specific : {}
}

function readEndpointLabel(info: Dictionary, host: string): string {
	return (
		stringValue(info.HostName) ||
		stringValue(info.Name) ||
		stringValue(info.DeviceName) ||
		stringValue(info.ProductName) ||
		stringValue(info.Model) ||
		host
	)
}

function parseRoutes(value: unknown): NvxRoute[] {
	const device = isRecord(value) ? value.Device : undefined
	const routing = isRecord(device) ? device.AvRouting : undefined
	const routes = isRecord(routing) ? routing.Routes : undefined
	if (!Array.isArray(routes)) return []
	return routes.filter(isRecord).map((route, index) => ({
		name: stringValue(route.Name) || `Routing${index}`,
		uniqueId: stringValue(route.UniqueId),
		videoSource: stringValue(route.VideoSource),
		audioSource: stringValue(route.AudioSource),
		usbSource: stringValue(route.UsbSource),
		automaticStreamRoutingEnabled: booleanValue(route.AutomaticStreamRoutingEnabled),
	}))
}

function parseAliasMap(raw: string): Map<string, string> {
	const map = new Map<string, string>()
	for (const line of raw.split(/\r?\n/)) {
		const trimmed = line.trim()
		if (!trimmed || !trimmed.includes('=')) continue
		const [key, label] = trimmed.split('=', 2)
		if (key.trim() && label.trim()) map.set(key.trim().toLowerCase(), label.trim())
	}
	return map
}

function sourceLabel(source: Partial<NvxSource>, aliases: Map<string, string>): string {
	for (const key of [source.id, source.sessionName, source.host]) {
		if (!key) continue
		const alias = aliases.get(key.toLowerCase())
		if (alias) return alias
	}
	return source.sessionName || source.host || source.id || 'NVX Source'
}

function parseDiscoveredStreams(value: unknown, host: string, rawAliases: string): NvxSource[] {
	const aliases = parseAliasMap(rawAliases)
	const device = isRecord(value) ? value.Device : undefined
	const discovered = isRecord(device) ? device.DiscoveredStreams : undefined
	const streams = isRecord(discovered) ? discovered.Streams : undefined
	if (!isRecord(streams)) return []

	const sources: NvxSource[] = []
	for (const [key, value] of Object.entries(streams)) {
		if (!isRecord(value)) continue
		const id = stringValue(value.UniqueId) || key
		const partial: Partial<NvxSource> = {
			id,
			sessionName: stringValue(value.SessionName) || key,
			host: parseHostFromUri(stringValue(value.RtspUri)) || host,
		}
		sources.push({
			id,
			label: sourceLabel(partial, aliases),
			sessionName: partial.sessionName ?? '',
			host: partial.host ?? host,
			multicastAddress: stringValue(value.MulticastAddress),
			rtspUri: stringValue(value.RtspUri),
			status: '',
			syncDetected: undefined,
			bitrate: numberOrUndefined(value.Bitrate),
		})
	}
	return sources
}

function parseXioSubscriptions(value: unknown, host: string, rawAliases: string): NvxSource[] {
	const aliases = parseAliasMap(rawAliases)
	const device = isRecord(value) ? value.Device : undefined
	const xio = isRecord(device) ? device.XioSubscription : undefined
	const subscriptions = isRecord(xio) ? xio.Subscriptions : undefined
	if (!isRecord(subscriptions)) return []

	const sources: NvxSource[] = []
	for (const [key, value] of Object.entries(subscriptions)) {
		if (!isRecord(value)) continue
		const id = stringValue(value.UniqueId) || (UUID_RE.test(key) ? key : '')
		if (!id) continue
		const partial: Partial<NvxSource> = {
			id,
			sessionName: stringValue(value.SessionName) || key,
			host: parseHostFromUri(stringValue(value.RtspUri)) || host,
		}
		sources.push({
			id,
			label: sourceLabel(partial, aliases),
			sessionName: partial.sessionName ?? '',
			host: partial.host ?? host,
			multicastAddress: stringValue(value.MulticastAddress),
			rtspUri: stringValue(value.RtspUri),
			status: stringValue(value.Status),
			syncDetected: booleanValue(value.IsSyncDetected),
			bitrate: numberOrUndefined(value.Bitrate),
		})
	}
	return sources
}

function parseStreamTransmit(value: unknown, host: string, rawAliases: string): NvxSource[] {
	const aliases = parseAliasMap(rawAliases)
	const device = isRecord(value) ? value.Device : undefined
	const transmit = isRecord(device) ? device.StreamTransmit : undefined
	const streams = isRecord(transmit) ? transmit.Streams : undefined
	if (!Array.isArray(streams)) return []

	const sources: NvxSource[] = []
	for (const value of streams) {
		if (!isRecord(value)) continue
		const id = stringValue(value.UUID) || stringValue(value.UniqueId)
		if (!id) continue
		const partial: Partial<NvxSource> = {
			id,
			sessionName: stringValue(value.RtspSessionName) || stringValue(value.SessionName) || id,
			host,
		}
		sources.push({
			id,
			label: sourceLabel(partial, aliases),
			sessionName: partial.sessionName ?? '',
			host,
			multicastAddress: stringValue(value.MulticastAddress),
			rtspUri: stringValue(value.StreamLocation),
			status: stringValue(value.Status),
			syncDetected: booleanValue(value.CodecReady),
			bitrate: numberOrUndefined(value.Bitrate),
		})
	}
	return sources
}

function numberOrUndefined(value: unknown): number | undefined {
	const parsed = Number(value)
	return Number.isFinite(parsed) ? parsed : undefined
}

function mergeSources(sources: NvxSource[]): NvxSource[] {
	const merged = new Map<string, NvxSource>()
	for (const source of sources) {
		const key = source.id || source.sessionName || source.rtspUri
		if (!key) continue
		const existing = merged.get(key)
		merged.set(key, existing ? { ...existing, ...source, label: existing.label || source.label } : source)
	}
	return [...merged.values()].sort((a, b) => a.label.localeCompare(b.label))
}

function parseHostFromUri(uri: string): string {
	if (!uri) return ''
	try {
		return new URL(uri).hostname
	} catch {
		return ''
	}
}

function ipToNumber(ip: string): number | undefined {
	const parts = ip.split('.').map((part) => Number(part))
	if (parts.length !== 4 || parts.some((part) => !Number.isInteger(part) || part < 0 || part > 255)) return undefined
	return ((parts[0] * 256 + parts[1]) * 256 + parts[2]) * 256 + parts[3]
}

function numberToIp(value: number): string {
	return [(value >>> 24) & 255, (value >>> 16) & 255, (value >>> 8) & 255, value & 255].join('.')
}

export function expandCidr(cidr: string, maxHosts = 1024): string[] {
	const [ip, prefixRaw] = cidr.trim().split('/', 2)
	const base = ipToNumber(ip)
	const prefix = Number(prefixRaw)
	if (base === undefined || !Number.isInteger(prefix) || prefix < 1 || prefix > 32) return []
	const hostBits = 32 - prefix
	const count = Math.min(2 ** hostBits, maxHosts)
	const mask = prefix === 32 ? 0xffffffff : (0xffffffff << hostBits) >>> 0
	const network = base & mask
	const start = prefix >= 31 ? network : network + 1
	const end = prefix >= 31 ? network + count - 1 : network + count - 2
	const hosts: string[] = []
	for (let value = start; value <= end && hosts.length < maxHosts; value++) hosts.push(numberToIp(value >>> 0))
	return hosts
}

function parseKnownHosts(raw: string): string[] {
	const hosts = new Set<string>()
	for (const entry of raw.split(/[\s,;]+/)) {
		const trimmed = entry.trim()
		if (trimmed) hosts.add(trimmed)
	}
	return [...hosts]
}

export async function discoverEndpoints(config: ModuleConfig, secrets: ModuleSecrets): Promise<DiscoveryResult> {
	return defaultProtocolSession.discoverEndpoints(config, secrets)
}

export function buildRoutePayload(sourceId: string, routeMode: DefaultRouteMode | SignalKind | 'av'): unknown {
	const route: Dictionary = {}
	if (routeMode === 'av-usb' || routeMode === 'av' || routeMode === 'video') route.VideoSource = sourceId
	if (routeMode === 'av-usb' || routeMode === 'av' || routeMode === 'audio') route.AudioSource = sourceId
	if (routeMode === 'av-usb' || routeMode === 'usb') route.UsbSource = sourceId

	return {
		Device: {
			AvRouting: {
				Routes: [route],
			},
		},
	}
}

export function buildRouteControlPayload(options: {
	usbFollowsVideo?: boolean
	secondaryAudioFollowsVideo?: boolean
}): unknown {
	const routeControl: Dictionary = {}
	if (options.usbFollowsVideo !== undefined) routeControl.IsUsbFollowsVideoEnabled = options.usbFollowsVideo
	if (options.secondaryAudioFollowsVideo !== undefined) {
		routeControl.IsSecondaryAudioFollowsVideoEnabled = options.secondaryAudioFollowsVideo
	}
	return {
		Device: {
			AvRouting: {
				RouteControl: routeControl,
			},
		},
	}
}

export function buildDeviceModePayload(mode: 'Transmitter' | 'Receiver'): unknown {
	return {
		Device: {
			DeviceSpecific: {
				DeviceMode: mode,
			},
		},
	}
}

export function buildHostnamePayload(name: string): unknown {
	return {
		Device: {
			DeviceInfo: {
				Name: name,
			},
		},
	}
}

export function buildTransmitBitratePayload(bitrate: number): unknown {
	return {
		Device: {
			StreamTransmit: {
				Streams: [
					{
						Bitrate: bitrate,
					},
				],
			},
		},
	}
}

export function buildInputPayload(input: string): unknown {
	return {
		Device: {
			DeviceSpecific: {
				VideoSource: input,
			},
		},
	}
}

export function buildUsbModePayload(mode: 'Local' | 'Remote'): unknown {
	return {
		Device: {
			Usb: {
				UsbPorts: [
					{
						Mode: mode,
					},
				],
			},
		},
	}
}

export function getRequestOptionsForEndpoint(
	endpoint: NvxEndpoint,
	config: ModuleConfig,
	secrets: ModuleSecrets,
): RequestOptions {
	return {
		...makeOptions(endpoint.host, endpoint.protocol, endpoint.authenticated, config, secrets),
		port: endpoint.port,
	}
}
