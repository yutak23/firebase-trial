// POST /api/receipts/scan?model=gemini-3.8-flash
// 本文: 画像のバイナリ（Content-Type に画像の形式を指定する）
// レシート画像から家計簿の入力内容を推定し、{ date, storeName, price, category } を返す
import { HttpError, toErrorResponse } from '../../_lib/http-error.js';
import { verifyRequest } from '../../_lib/verify-firebase.js';
import {
	DEFAULT_RECEIPT_MODEL,
	RECEIPT_MAX_IMAGE_BYTES,
	RECEIPT_MIME_TYPES,
	buildGeminiBody,
	extractText,
	findReceiptModel,
	sanitizeReceipt,
	toErrorDetail
} from '../../_lib/receipt.js';

const GEMINI_TIMEOUT_MS = 60 * 1000;

const parseRequest = async (request) => {
	const mimeType = request.headers.get('Content-Type');
	if (!RECEIPT_MIME_TYPES.includes(mimeType))
		throw new HttpError('invalid-argument', 'invalid request.');

	// 画面側でモデルを選べるようにしているが、未指定でも既定モデルで動くようにする
	const modelId = new URL(request.url).searchParams.get('model');
	const model =
		modelId === null ? DEFAULT_RECEIPT_MODEL : findReceiptModel(modelId);
	if (!model) throw new HttpError('invalid-argument', 'unsupported model.');

	// 大きすぎる本文は読み込む前に弾く
	const contentLength = Number(request.headers.get('Content-Length') ?? 0);
	if (contentLength > RECEIPT_MAX_IMAGE_BYTES)
		throw new HttpError('invalid-argument', 'image is too large.');
	const image = new Uint8Array(await request.arrayBuffer());
	if (image.length > RECEIPT_MAX_IMAGE_BYTES)
		throw new HttpError('invalid-argument', 'image is too large.');
	if (image.length === 0)
		throw new HttpError('invalid-argument', 'invalid request.');

	return { image, mimeType, model };
};

const callGemini = async ({ image, mimeType, model }, apiKey) => {
	try {
		const response = await fetch(
			`https://generativelanguage.googleapis.com/v1beta/models/${model.id}:generateContent`,
			{
				method: 'POST',
				headers: {
					'Content-Type': 'application/json',
					'x-goog-api-key': apiKey
				},
				body: buildGeminiBody({
					image,
					mimeType,
					thinkingLevel: model.thinkingLevel
				}),
				signal: AbortSignal.timeout(GEMINI_TIMEOUT_MS)
			}
		);
		if (!response.ok) {
			const error = new Error(await response.text());
			error.name = 'ApiError';
			error.status = response.status;
			throw error;
		}
		return await response.json();
	} catch (e) {
		const detail = toErrorDetail('gemini', e, { model: model.id });
		// 画像や抽出結果自体はログに残さない
		console.error('scanReceipt gemini failure', detail);
		throw new HttpError('internal', 'failed to call the model.', detail);
	}
};

const parseReceipt = (response, model) => {
	const text = extractText(response);
	try {
		return sanitizeReceipt(JSON.parse(text));
	} catch (e) {
		// 安全性フィルタやトークン上限で本文が空になることがあるため、
		// 応答自体は残さず切り分けに必要な情報だけを返す。
		// JSON.parse のメッセージには応答の一部が含まれるため、ログには出さない
		const extra = {
			model: model.id,
			finishReason: response?.candidates?.[0]?.finishReason ?? null,
			blockReason: response?.promptFeedback?.blockReason ?? null,
			textLength: text.length
		};
		console.error('scanReceipt parse failure', extra);
		throw new HttpError(
			'internal',
			'failed to parse the model response.',
			toErrorDetail('parse', e, extra)
		);
	}
};

// eslint-disable-next-line import/prefer-default-export
export const onRequestPost = async ({ request, env }) => {
	try {
		const { uid } = await verifyRequest(request, env);
		const input = await parseRequest(request);

		if (!env.GEMINI_API_KEY) {
			console.error('GEMINI_API_KEY is not set');
			throw new HttpError('internal', 'GEMINI_API_KEY is not configured.');
		}

		const response = await callGemini(input, env.GEMINI_API_KEY);
		const result = parseReceipt(response, input.model);

		console.log(
			'scanReceipt success',
			`uid: ${uid}`,
			`model: ${input.model.id}`,
			`detected: ${result.price !== null}`
		);
		return Response.json(result, { headers: { 'Cache-Control': 'no-store' } });
	} catch (e) {
		if (!(e instanceof HttpError)) console.error('scanReceipt failure', e);
		return toErrorResponse(e);
	}
};
