// 画面に { code, message, details } として返すエラー。
// code は以前の Cloud Functions（callable）と同じ名前を使う
const STATUS_BY_CODE = {
	'invalid-argument': 400,
	'failed-precondition': 400,
	unauthenticated: 401,
	unavailable: 503,
	internal: 500
};

export class HttpError extends Error {
	constructor(code, message, details = undefined) {
		super(message);
		this.name = 'HttpError';
		this.code = code;
		this.details = details;
		this.status = STATUS_BY_CODE[code] ?? 500;
	}
}

export const toErrorResponse = (error) => {
	// 想定外の例外は、内部の情報を漏らさないよう内容を伏せる
	const known =
		error instanceof HttpError
			? error
			: new HttpError('internal', 'unexpected error.');
	return Response.json(
		{ code: known.code, message: known.message, details: known.details },
		{ status: known.status, headers: { 'Cache-Control': 'no-store' } }
	);
};
