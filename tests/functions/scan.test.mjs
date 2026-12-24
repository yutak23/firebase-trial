// POST /api/receipts/scan のテスト。公開鍵の配布元と Gemini への通信は差し替える
import { after, before, beforeEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { SignJWT, UnsecuredJWT, exportJWK, generateKeyPair } from 'jose';

import { onRequestPost } from '../../functions/api/receipts/scan.js';
import { RECEIPT_MODELS } from '../../functions/_lib/receipt.js';
import { AI_MODELS } from '../../src/constants/ai-model.js';

const PROJECT_ID = 'fir-cloud-functions-trial';
const PROJECT_NUMBER = '830437244276';
const ID_ISSUER = `https://securetoken.google.com/${PROJECT_ID}`;
const APP_CHECK_ISSUER = `https://firebaseappcheck.googleapis.com/${PROJECT_NUMBER}`;
const IMAGE = Buffer.from('dummy image');
const API_KEY = 'test-api-key';

// Workers ランタイムにはあるが、Node.js 24 には無い
if (!Uint8Array.prototype.toBase64)
	// eslint-disable-next-line no-extend-native
	Uint8Array.prototype.toBase64 = function toBase64({ alphabet } = {}) {
		// jose も base64url の指定付きで使う
		return Buffer.from(this).toString(alphabet ?? 'base64');
	};

const originalFetch = globalThis.fetch;
const originalConsole = { log: console.log, error: console.error };
let idKey;
let appCheckKey;
let otherKey;
let jwks;
let geminiCalls;
let geminiResponse;
let logs;

const geminiOk = (value) =>
	Response.json({
		candidates: [
			{
				content: {
					parts: [
						{ text: '考え中', thought: true },
						{ text: typeof value === 'string' ? value : JSON.stringify(value) }
					]
				},
				finishReason: 'STOP'
			}
		]
	});

const sign = (key, kid, { iss, aud, sub = 'uid-a', exp = '1h' }) => {
	const jwt = new SignJWT({}).setProtectedHeader({ alg: 'RS256', kid });
	if (sub !== null) jwt.setSubject(sub);
	return jwt
		.setIssuer(iss)
		.setAudience(aud)
		.setIssuedAt()
		.setExpirationTime(exp)
		.sign(key);
};
const idToken = (claims = {}, key = idKey) =>
	sign(key, 'id', { iss: ID_ISSUER, aud: PROJECT_ID, ...claims });
const appCheckToken = (claims = {}, key = appCheckKey) =>
	sign(key, 'app', {
		iss: APP_CHECK_ISSUER,
		aud: [`projects/${PROJECT_NUMBER}`, `projects/${PROJECT_ID}`],
		sub: 'app-id',
		...claims
	});

const call = async ({
	id,
	appCheck,
	body = IMAGE,
	type = 'image/jpeg',
	query = '',
	origin = 'https://example.com',
	env = { GEMINI_API_KEY: API_KEY }
} = {}) => {
	const auth = id === undefined ? await idToken() : id;
	const app = appCheck === undefined ? await appCheckToken() : appCheck;
	const headers = new Headers();
	if (type) headers.set('Content-Type', type);
	if (auth) headers.set('Authorization', `Bearer ${auth}`);
	if (app) headers.set('X-Firebase-AppCheck', app);
	const response = await onRequestPost({
		request: new Request(`${origin}/api/receipts/scan?${query}`, {
			method: 'POST',
			headers,
			body
		}),
		env
	});
	return { status: response.status, body: await response.json() };
};

before(async () => {
	const pairs = await Promise.all(
		[1, 2, 3].map(() => generateKeyPair('RS256'))
	);
	[idKey, appCheckKey, otherKey] = pairs.map((pair) => pair.privateKey);
	const [idJwk, appJwk] = await Promise.all(
		pairs.slice(0, 2).map((pair) => exportJWK(pair.publicKey))
	);
	jwks = {
		'www.googleapis.com': { keys: [{ ...idJwk, kid: 'id', alg: 'RS256' }] },
		'firebaseappcheck.googleapis.com': {
			keys: [{ ...appJwk, kid: 'app', alg: 'RS256' }]
		}
	};
	globalThis.fetch = async (input, init) => {
		const url = new URL(String(input));
		if (jwks[url.hostname]) return Response.json(jwks[url.hostname]);
		assert.equal(url.hostname, 'generativelanguage.googleapis.com');
		geminiCalls.push({ url, init });
		return geminiResponse(url);
	};
	console.log = (...args) => logs.push(args);
	console.error = (...args) => logs.push(args);
});

after(() => {
	globalThis.fetch = originalFetch;
	Object.assign(console, originalConsole);
});

beforeEach(() => {
	geminiCalls = [];
	logs = [];
	geminiResponse = () =>
		geminiOk({
			date: '2026-12-01',
			storeName: ' テスト商店 ',
			totalPrice: 1280,
			category: 'food_expenses'
		});
});

describe('正常系', () => {
	it('Gemini の結果を整えて返す', async () => {
		const { status, body } = await call();
		assert.equal(status, 200);
		assert.deepEqual(body, {
			date: '2026-12-01',
			storeName: 'テスト商店',
			price: 1280,
			category: 'food_expenses'
		});
	});

	it('画像・モデル・キーを正しい形で Gemini に渡す', async () => {
		await call({ type: 'image/png', query: 'model=gemini-3.5-flash-lite' });
		const [{ url, init }] = geminiCalls;
		assert.equal(
			url.pathname,
			'/v1beta/models/gemini-3.5-flash-lite:generateContent'
		);
		assert.equal(url.search, '');
		assert.equal(init.headers['x-goog-api-key'], API_KEY);
		const sent = JSON.parse(init.body);
		assert.deepEqual(sent.contents[0].parts[0], {
			inlineData: { mimeType: 'image/png', data: IMAGE.toString('base64') }
		});
		assert.match(sent.contents[0].parts[1].text, /レシート/);
		assert.equal(sent.generationConfig.thinkingConfig.thinkingLevel, 'LOW');
	});

	it('モデル未指定なら既定のモデルを使う', async () => {
		await call();
		assert.ok(geminiCalls[0].url.pathname.includes(RECEIPT_MODELS[0].id));
	});

	it('画面の選択肢とサーバの許可リストが一致している', () => {
		assert.deepEqual(
			AI_MODELS.map(({ id }) => id),
			RECEIPT_MODELS.map(({ id }) => id)
		);
	});
});

describe('トークンの検証', () => {
	const rejects = async (options, status, code) => {
		const result = await call(options);
		assert.equal(result.status, status);
		assert.equal(result.body.code, code);
		assert.equal(geminiCalls.length, 0);
	};

	it('ID トークンが無い・不正なら 401', async () => {
		await rejects({ id: null }, 401, 'unauthenticated');
		await rejects({ id: 'broken' }, 401, 'unauthenticated');
		const invalid = await Promise.all([
			idToken({}, otherKey),
			idToken({ iss: 'https://securetoken.google.com/other' }),
			idToken({ aud: 'other' }),
			idToken({ exp: '-1h' }),
			idToken({ sub: null }),
			idToken({ sub: '' })
		]);
		await invalid.reduce(
			(prev, id) => prev.then(() => rejects({ id }, 401, 'unauthenticated')),
			Promise.resolve()
		);
	});

	it('App Check トークンが無い・不正なら 400', async () => {
		await rejects({ appCheck: null }, 400, 'failed-precondition');
		const invalid = await Promise.all([
			appCheckToken({}, otherKey),
			appCheckToken({ iss: 'https://firebaseappcheck.googleapis.com/1' }),
			appCheckToken({ aud: ['projects/1'] }),
			appCheckToken({ exp: '-1h' }),
			idToken()
		]);
		await invalid.reduce(
			(prev, appCheck) =>
				prev.then(() => rejects({ appCheck }, 400, 'failed-precondition')),
			Promise.resolve()
		);
	});

	it('署名の無いトークンは、ローカルでだけ受け付ける', async () => {
		const id = new UnsecuredJWT({}).setSubject('uid-a').encode();
		const local = { GEMINI_API_KEY: API_KEY, ENVIRONMENT: 'local' };
		const origin = 'http://127.0.0.1:8788';

		assert.equal(
			(await call({ id, appCheck: null, env: local, origin })).status,
			200
		);
		geminiCalls = [];
		await rejects({ id }, 401, 'unauthenticated');
		await rejects({ id, origin }, 401, 'unauthenticated');
		// 本番に誤って ENVIRONMENT=local を設定した場合
		await rejects({ id, env: local }, 401, 'unauthenticated');
	});
});

describe('入力の検証', () => {
	[
		['画像の形式', { type: 'image/gif' }],
		['形式の指定なし', { type: null }],
		['許可していないモデル', { query: 'model=other' }],
		['空の画像', { body: Buffer.alloc(0) }],
		['大きすぎる画像', { body: Buffer.alloc(2 * 1024 * 1024 + 1) }]
	].forEach(([name, options]) => {
		it(`${name}は 400`, async () => {
			const { status, body } = await call(options);
			assert.equal(status, 400);
			assert.equal(body.code, 'invalid-argument');
			assert.equal(geminiCalls.length, 0);
		});
	});
});

describe('混雑時の切り替え', () => {
	const LITE = 'gemini-3.5-flash-lite';
	const busy = () =>
		Response.json(
			{ error: { code: 503, message: 'high demand', status: 'UNAVAILABLE' } },
			{ status: 503 }
		);
	const timeout = () => {
		throw new DOMException('aborted due to timeout', 'TimeoutError');
	};
	const ok = () => geminiOk({ totalPrice: 500 });
	const calledModels = () =>
		geminiCalls.map(({ url }) => /models\/(.+):/.exec(url.pathname)[1]);

	[
		['503', busy],
		['タイムアウト', timeout]
	].forEach(([name, fail]) => {
		it(`${name}なら 3.5 Flash Lite でやり直す`, async () => {
			geminiResponse = ({ pathname }) =>
				pathname.includes(LITE) ? ok() : fail();
			const { status, body } = await call();
			assert.equal(status, 200);
			assert.equal(body.price, 500);
			assert.deepEqual(calledModels(), [RECEIPT_MODELS[0].id, LITE]);
		});
	});

	it('両方だめなら、両方の失敗が分かるエラーを返す', async () => {
		geminiResponse = ({ pathname }) =>
			pathname.includes(LITE) ? busy() : timeout();
		const { status, body } = await call();
		assert.equal(status, 500);
		assert.equal(geminiCalls.length, 2);
		assert.equal(body.details.model, LITE);
		assert.equal(body.details.status, 503);
		assert.deepEqual(body.details.fallbackFrom, {
			model: RECEIPT_MODELS[0].id,
			name: 'TimeoutError',
			status: null
		});
	});

	it('3.5 Flash Lite を選んでいるときはやり直さない', async () => {
		geminiResponse = busy;
		const { status } = await call({ query: `model=${LITE}` });
		assert.equal(status, 500);
		assert.deepEqual(calledModels(), [LITE]);
	});
});

describe('Gemini の失敗', () => {
	it('エラーの概要を返す（429 を画面で判別できる）', async () => {
		geminiResponse = () =>
			Response.json(
				{
					error: {
						code: 429,
						message: 'quota exceeded key=secret-value',
						status: 'RESOURCE_EXHAUSTED'
					}
				},
				{ status: 429 }
			);
		const { status, body } = await call();
		assert.equal(status, 500);
		assert.equal(body.details.stage, 'gemini');
		assert.equal(body.details.status, 429);
		// 混雑ではないのでやり直さない
		assert.equal(geminiCalls.length, 1);
		assert.equal(body.details.apiStatus, 'RESOURCE_EXHAUSTED');
		assert.doesNotMatch(JSON.stringify([body, logs]), /secret-value/);
	});

	it('応答が JSON でなければ parse の失敗として返す', async () => {
		geminiResponse = () => geminiOk('秘密の店名');
		const { status, body } = await call();
		assert.equal(status, 500);
		assert.equal(body.details.stage, 'parse');
		assert.equal(body.details.finishReason, 'STOP');
		assert.doesNotMatch(JSON.stringify(logs), /秘密/);
	});

	it('API キーが未設定なら分かるエラーにする', async () => {
		const { status, body } = await call({ env: {} });
		assert.equal(status, 500);
		assert.match(body.message, /GEMINI_API_KEY/);
	});
});
