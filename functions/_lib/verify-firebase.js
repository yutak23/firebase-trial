// Firebase Authentication の ID トークンと App Check のトークンを、Google の公開鍵で検証する
import { createRemoteJWKSet, decodeJwt, errors, jwtVerify } from 'jose';

import { HttpError } from './http-error.js';

// どちらも公開情報（秘密情報ではない）
const PROJECT_ID = 'fir-cloud-functions-trial';
const PROJECT_NUMBER = '830437244276';

const ID_TOKEN_ISSUER = `https://securetoken.google.com/${PROJECT_ID}`;
const APP_CHECK_ISSUER = `https://firebaseappcheck.googleapis.com/${PROJECT_NUMBER}`;

// 公開鍵は jose がモジュール内にキャッシュする
const idTokenKeys = createRemoteJWKSet(
	new URL(
		'https://www.googleapis.com/service_accounts/v1/jwk/securetoken@system.gserviceaccount.com'
	)
);
const appCheckKeys = createRemoteJWKSet(
	new URL('https://firebaseappcheck.googleapis.com/v1/jwks')
);

// Auth エミュレータのトークンには署名が無いため、ローカルでだけ署名の検証を省く。
// 本番に誤って ENVIRONMENT=local を設定しても検証が外れないよう、ホスト名も確認する
export const isLocalRequest = (request, env) =>
	env.ENVIRONMENT === 'local' &&
	['localhost', '127.0.0.1'].includes(new URL(request.url).hostname);

const verify = async (token, keys, options, onInvalid) => {
	try {
		const { payload } = await jwtVerify(token, keys, {
			algorithms: ['RS256'],
			requiredClaims: ['exp', 'sub'],
			...options
		});
		if (!payload.sub) throw new errors.JWTInvalid('sub is empty');
		return payload;
	} catch (e) {
		// 公開鍵を取得できないのは、トークンの誤りではなく一時的な障害
		if (
			!(e instanceof errors.JOSEError) ||
			e instanceof errors.JWKSTimeout ||
			e.code === 'ERR_JOSE_GENERIC'
		) {
			console.error('failed to fetch the public keys', e);
			throw new HttpError('unavailable', 'failed to fetch the public keys.');
		}
		throw onInvalid(e);
	}
};

const verifyIdToken = async (request, isLocal) => {
	const [, token] =
		/^Bearer (\S+)$/.exec(request.headers.get('Authorization') ?? '') ?? [];
	if (!token)
		throw new HttpError(
			'unauthenticated',
			'The function must be called while authenticated.'
		);

	const onInvalid = (e) =>
		new HttpError('unauthenticated', 'The ID token is invalid.', {
			stage: 'auth',
			reason: e.code ?? null
		});

	if (isLocal) {
		try {
			return decodeJwt(token);
		} catch (e) {
			throw onInvalid(e);
		}
	}

	return verify(
		token,
		idTokenKeys,
		{ issuer: ID_TOKEN_ISSUER, audience: PROJECT_ID },
		onInvalid
	);
};

const verifyAppCheck = async (request) => {
	const token = request.headers.get('X-Firebase-AppCheck');
	if (!token)
		throw new HttpError(
			'failed-precondition',
			'The function must be called from an App Check verified app.'
		);

	return verify(
		token,
		appCheckKeys,
		{ issuer: APP_CHECK_ISSUER, audience: `projects/${PROJECT_NUMBER}` },
		(e) =>
			new HttpError('failed-precondition', 'The App Check token is invalid.', {
				stage: 'app-check',
				reason: e.code ?? null
			})
	);
};

// 検証済みのユーザーの uid を返す
export const verifyRequest = async (request, env) => {
	const isLocal = isLocalRequest(request, env);
	if (!isLocal) await verifyAppCheck(request);
	const { sub } = await verifyIdToken(request, isLocal);
	return { uid: sub };
};
