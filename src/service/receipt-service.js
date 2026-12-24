import { getToken } from 'firebase/app-check';

import { appCheck, auth } from '@/firebase';

const createError = (code, message, details) => {
	const error = new Error(message);
	error.code = code;
	error.details = details;
	return error;
};

// App Check のトークンが必要かどうかはサーバ側で判断する
// （ローカルでは取得できないことがあり、サーバ側でも検証しない）
const fetchAppCheckToken = async () => {
	try {
		const { token } = await getToken(appCheck);
		return token;
	} catch (e) {
		console.warn('failed to get the App Check token.', e);
		return null;
	}
};

const base64ToBytes = (base64) =>
	Uint8Array.from(atob(base64), (char) => char.charCodeAt(0));

// { date, storeName, price, category } を返す
// model は未指定ならサーバ側（functions/_lib/receipt.js）の既定モデルが使われる
const scanReceipt = async ({ imageBase64, mimeType, model }) => {
	if (!auth.currentUser) throw createError('unauthenticated', 'not signed in.');

	const [idToken, appCheckToken] = await Promise.all([
		auth.currentUser.getIdToken(),
		fetchAppCheckToken()
	]);

	const query = model ? `?${new URLSearchParams({ model })}` : '';

	const response = await fetch(`/api/receipts/scan${query}`, {
		method: 'POST',
		headers: {
			'Content-Type': mimeType,
			Authorization: `Bearer ${idToken}`,
			...(appCheckToken ? { 'X-Firebase-AppCheck': appCheckToken } : {})
		},
		// サーバ側の CPU 時間を抑えるため、base64 ではなくバイナリで送る
		body: base64ToBytes(imageBase64),
		// Cloudflare Access のセッションが切れているとログイン画面へリダイレクトされる
		redirect: 'manual'
	});
	if (response.type === 'opaqueredirect')
		throw createError(
			'unauthenticated',
			'The Cloudflare Access session has expired. Please reload the page.'
		);

	let body;
	try {
		body = await response.json();
	} catch (e) {
		// CPU 時間の超過などで Cloudflare が返すエラーページは JSON ではない
		throw createError('internal', 'unexpected response.', {
			stage: 'response',
			status: response.status
		});
	}

	if (!response.ok) throw createError(body.code, body.message, body.details);
	return body;
};

// eslint-disable-next-line import/prefer-default-export
export { scanReceipt };
