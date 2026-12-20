// Firestore から読んだ家計簿の明細を、スプレッドシートに取り込む CSV の行に変換する。
// Firestore に依存しない純粋な処理だけを置き、単体テストできるようにしている。
import { DateTime } from 'luxon';

// Timestamp は UTC で保存されているため、日本時間に直してから日付にする
// （UTC のままだと毎月1日の 0〜9時の明細が前月に入ってしまう）
export const TIME_ZONE = 'Asia/Tokyo';

export const UNSET_CATEGORY = '(未設定)';

// date / cateory / price / payer は、これまで使っていたコネクテッドシートと同じ列名にしている。
// スプレッドシートのピボットテーブルの参照先を差し替えるだけで使い続けられるようにするため。
// cateory は Firestore に保存されているフィールド名の typo だが、上記の理由でそのままにする
export const COLUMNS = [
	'group_id',
	'group_name',
	'book_id',
	'date',
	'cateory',
	'category_label',
	'price',
	'payer',
	'payer_name',
	'memo'
];

// 利用者が入力した文字列を含む列。スプレッドシートで数式として解釈されないように扱う
const TEXT_COLUMNS = new Set([
	'group_name',
	'category_label',
	'payer_name',
	'memo'
]);

const MONTH_PATTERN = /^\d{4}-(0[1-9]|1[0-2])$/;

const isNonEmptyString = (value) =>
	typeof value === 'string' && value.trim() !== '';

export const parseMonth = (value, optionName) => {
	if (value === undefined || value === null) return null;
	if (!MONTH_PATTERN.test(value))
		throw new Error(
			`--${optionName} は yyyy-MM 形式で指定してください（例: 2024-01）: ${value}`
		);
	return value;
};

// Firestore の Timestamp（toDate を持つ）または Date を、日本時間の yyyy-MM-dd にする
export const toLocalDate = (value) => {
	const date = typeof value?.toDate === 'function' ? value.toDate() : value;
	if (!(date instanceof Date) || Number.isNaN(date.getTime())) return null;
	return DateTime.fromJSDate(date, { zone: TIME_ZONE }).toFormat('yyyy-MM-dd');
};

// 返金などでマイナスの金額も登録されているため、0 以下も捨てずにそのまま返す
export const toPrice = (value) => {
	if (typeof value === 'number') return Number.isFinite(value) ? value : null;
	if (isNonEmptyString(value) && Number.isFinite(Number(value)))
		return Number(value);
	return null;
};

const compareRows = (a, b) => {
	// 日付の無い明細は末尾に回す
	if (a.date !== b.date) {
		if (a.date === null) return 1;
		if (b.date === null) return -1;
		return a.date < b.date ? -1 : 1;
	}
	if (a.group_id !== b.group_id) return a.group_id < b.group_id ? -1 : 1;
	if (a.book_id !== b.book_id) return a.book_id < b.book_id ? -1 : 1;
	return 0;
};

// books: [{ id, groupId, data }]（groupId はドキュメントのパスから取ったもの）
// groupNames / payerNames: Map<id, 表示名>
// categoryLabels: { [カテゴリーID]: 表示名 }
export const toBookRows = ({
	books,
	groupNames = new Map(),
	payerNames = new Map(),
	categoryLabels = {},
	jointLabel = '',
	from = null,
	to = null,
	groupId = null
}) => {
	const rows = [];
	const warnings = [];

	books.forEach((book) => {
		const data = book.data ?? {};
		const rowGroupId = isNonEmptyString(data.group_id)
			? data.group_id
			: book.groupId;
		if (groupId && rowGroupId !== groupId) return;

		const bookId = isNonEmptyString(data.book_id) ? data.book_id : book.id;
		// 明細の内容（メモなど）は警告に出さず、場所を特定できる ID だけを出す
		const where = `groups/${rowGroupId}/books/${book.id}`;

		const date = toLocalDate(data.date);
		if (date === null) {
			if (from || to) {
				warnings.push(`日付が読めないため期間指定の対象外にしました: ${where}`);
				return;
			}
			warnings.push(`日付が読めません（date を空で出力）: ${where}`);
		} else {
			const month = date.slice(0, 7);
			if ((from && month < from) || (to && month > to)) return;
		}

		const price = toPrice(data.price);
		if (price === null)
			warnings.push(`金額が読めません（price を空で出力）: ${where}`);

		// 将来フィールド名の typo を直した場合にも読めるようにしておく
		const rawCategory = data.cateory ?? data.category;
		const category = isNonEmptyString(rawCategory)
			? rawCategory
			: UNSET_CATEGORY;

		const payer = isNonEmptyString(data.payer) ? data.payer : '';
		const payerName =
			payer === 'joint' ? jointLabel : (payerNames.get(payer) ?? '');

		rows.push({
			group_id: rowGroupId,
			group_name: groupNames.get(rowGroupId) ?? '',
			book_id: bookId,
			date,
			cateory: category,
			category_label: categoryLabels[category] ?? category,
			price,
			payer,
			payer_name: payerName,
			memo: typeof data.memo === 'string' ? data.memo : ''
		});
	});

	rows.sort(compareRows);
	return { rows, warnings };
};

// = + - @ で始まる文字列はスプレッドシートで数式として解釈されるため、先頭に ' を付けて文字列として扱わせる
// （CSV インジェクション対策。金額のマイナスを壊さないよう、文字列の列だけに適用する）
const FORMULA_PREFIX = /^[=+\-@\t\r]/;

export const escapeCsvField = (value, { text = false } = {}) => {
	if (value === null || value === undefined) return '';

	let field = String(value);
	if (text && FORMULA_PREFIX.test(field)) field = `'${field}`;

	return /[",\r\n]/.test(field) || /^\s|\s$/.test(field)
		? `"${field.replaceAll('"', '""')}"`
		: field;
};

export const toCsv = (rows) => {
	const lines = [
		COLUMNS.join(','),
		...rows.map((row) =>
			COLUMNS.map((column) =>
				escapeCsvField(row[column], { text: TEXT_COLUMNS.has(column) })
			).join(',')
		)
	];
	return `${lines.join('\r\n')}\r\n`;
};
