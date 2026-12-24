// レシート画像から家計簿の入力内容を推定する
// gemini-2.5-flash は新規ユーザーには提供されなくなり404になるため、後継モデルを使う
// （ListModelsには残るが generateContent すると NOT_FOUND になる）
// 画面（src/constants/ai-model.js）の選択肢と対応させること。
// 呼び出し元の指定をそのままモデル名に使うと未検証・高額なモデルを叩かれるため、
// ここにある値だけを許可する
export const RECEIPT_MODELS = [
	// レシートの読み取りは responseSchema で出力が固定されており、
	// 長い思考を必要としないためレイテンシとコストを優先して thinkingLevel を下げる
	// （小計/合計の判別や和暦変換の判断は残したいので MINIMAL にはしない）
	// Gemini 3 系は thinkingBudget ではなく thinkingLevel で指定する
	// 先頭がモデル未指定時の既定
	{ id: 'gemini-3.8-flash', thinkingLevel: 'LOW' },
	{ id: 'gemini-3.7-flash', thinkingLevel: 'LOW' },
	{ id: 'gemini-3.6-flash', thinkingLevel: 'LOW' },
	{ id: 'gemini-3.5-flash-lite', thinkingLevel: 'LOW' }
];
export const DEFAULT_RECEIPT_MODEL = RECEIPT_MODELS[0];
// 選ばれたモデルが混雑しているときに代わりに使うモデル
export const FALLBACK_RECEIPT_MODEL = RECEIPT_MODELS.find(
	({ id }) => id === 'gemini-3.5-flash-lite'
);
export const findReceiptModel = (id) =>
	RECEIPT_MODELS.find((model) => model.id === id) ?? null;
export const RECEIPT_MIME_TYPES = ['image/jpeg', 'image/png', 'image/webp'];
export const RECEIPT_MAX_IMAGE_BYTES = 2 * 1024 * 1024;
const RECEIPT_CATEGORIES = [
	'food_expenses',
	'commodity_expenses',
	'medical_expense',
	'clothing_expenses',
	'transportation_expenses',
	'rent_expenses',
	'utilities_expense',
	'maternity_baby_expense',
	'another_expense'
];
const RECEIPT_PROMPT = `あなたは日本語のレシートを読み取るアシスタントです。
添付されたレシート画像から以下の情報を抽出し、JSONで返してください。

- totalPrice: 実際に支払った金額（円、整数）。
  「合計」「お買上計」「税込合計」などの行を採用すること。
  「小計」「課税対象額」「お預り」「お釣り」「ポイント」は採用しないこと。
  クーポンや値引きが適用されている場合は、値引き後の実支払額を採用すること。
  画像がレシートではない、または金額が読み取れない場合は 0 にすること。
- date: レシートの発行日を yyyy-MM-dd 形式で。読み取れない場合は空文字にすること。
  和暦の場合は西暦に変換すること。
- storeName: 店舗の屋号のみ。支店名・住所・電話番号・法人格は含めないこと。
  読み取れない場合は空文字にすること。
- category: 購入内容から最も近いものを次のIDから1つだけ選ぶこと。
  food_expenses（食費）, commodity_expenses（日用品費）, medical_expense（医療費）,
  clothing_expenses（服飾費）, transportation_expenses（交通費）, rent_expenses（家賃）,
  utilities_expense（水道光熱費）, maternity_baby_expense（妊婦/Baby費）,
  another_expense（その他）
  判断できない場合は another_expense にすること。`;

// Gemini に送る JSON の、画像（base64）の前後の部分。
// 無料枠の CPU 時間（1リクエスト 10ms）に収めるため、大きな base64 を JSON.stringify に通さず、
// 前後の文字列とつなぐだけにする。
// 呼び出し元の文字列をそのまま埋め込むと JSON を書き換えられるため、必ずここでバイト列から変換する
const IMAGE_PLACEHOLDER = '__IMAGE__';
export const buildGeminiBody = ({ image, mimeType, thinkingLevel }) => {
	const [head, tail] = JSON.stringify({
		contents: [
			{
				role: 'user',
				parts: [
					{ inlineData: { mimeType, data: IMAGE_PLACEHOLDER } },
					{ text: RECEIPT_PROMPT }
				]
			}
		],
		generationConfig: {
			thinkingConfig: { thinkingLevel },
			responseMimeType: 'application/json',
			responseSchema: {
				type: 'OBJECT',
				properties: {
					date: { type: 'STRING' },
					storeName: { type: 'STRING' },
					totalPrice: { type: 'INTEGER' },
					category: { type: 'STRING' }
				},
				required: ['date', 'storeName', 'totalPrice', 'category'],
				propertyOrdering: ['date', 'storeName', 'totalPrice', 'category']
			}
		}
	}).split(IMAGE_PLACEHOLDER);
	return head + image.toBase64() + tail;
};

// 応答の本文（思考の要約は除く）をつなげて返す
export const extractText = (response) =>
	(response?.candidates?.[0]?.content?.parts ?? [])
		.filter((part) => !part.thought && typeof part.text === 'string')
		.map((part) => part.text)
		.join('');

// クエリパラメータのAPIキーなど、詳細を返す際に漏れると困る値を伏せる
const redactSecrets = (message) =>
	message.replace(/(key|token|apikey|api_key)=[^&\s"']+/gi, '$1=***');

// Gemini API のエラー応答の本文から、画面で読める形になるよう中身を取り出す
// 例: {"error":{"code":404,"message":"models/... is not found ...","status":"NOT_FOUND"}}
const unwrapApiErrorMessage = (message) => {
	try {
		const { error } = JSON.parse(message);
		if (!error || typeof error.message !== 'string') return null;
		return {
			apiStatus: error.status ?? error.code ?? null,
			message: error.message
		};
	} catch (e) {
		return null;
	}
};

// 画面側で原因を切り分けられるよう、機微情報を含まない範囲でエラーの概要を返す
export const toErrorDetail = (stage, e, extra = {}) => {
	const raw = typeof e?.message === 'string' ? e.message : '';
	const api = unwrapApiErrorMessage(raw);

	return {
		stage,
		name: typeof e?.name === 'string' ? e.name : 'Error',
		// タイムアウト（DOMException）の code は HTTP のステータスと紛らわしい番号なので使わない
		status: e?.status ?? null,
		...(api ? { apiStatus: api.apiStatus } : {}),
		message: redactSecrets(api?.message ?? raw).slice(0, 500),
		...extra
	};
};

// モデルの出力は信用せず、アプリが扱える値に丸めてから返す
export const sanitizeReceipt = (parsed) => {
	const price =
		Number.isInteger(parsed.totalPrice) && parsed.totalPrice > 0
			? parsed.totalPrice
			: null;

	const date =
		typeof parsed.date === 'string' &&
		/^\d{4}-\d{2}-\d{2}$/.test(parsed.date) &&
		!Number.isNaN(new Date(parsed.date).getTime())
			? parsed.date
			: null;

	const storeName =
		typeof parsed.storeName === 'string' && parsed.storeName.trim() !== ''
			? parsed.storeName.trim().slice(0, 100)
			: null;

	const category = RECEIPT_CATEGORIES.includes(parsed.category)
		? parsed.category
		: 'another_expense';

	return { date, storeName, price, category };
};
