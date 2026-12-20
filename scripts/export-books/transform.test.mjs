import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

import {
	COLUMNS,
	UNSET_CATEGORY,
	escapeCsvField,
	parseMonth,
	toBookRows,
	toCsv,
	toLocalDate,
	toPrice
} from './transform.mjs';

// Firestore の Timestamp と同じく toDate() を持つオブジェクト
const timestamp = (iso) => ({ toDate: () => new Date(iso) });

const book = (id, data, groupId = 'g1') => ({ id, groupId, data });

describe('parseMonth', () => {
	it('yyyy-MM を受け付け、未指定は null を返す', () => {
		assert.equal(parseMonth('2024-01', 'from'), '2024-01');
		assert.equal(parseMonth(undefined, 'from'), null);
	});

	it('形式が違えばオプション名入りのエラーにする', () => {
		assert.throws(() => parseMonth('2024-13', 'to'), /--to/);
		assert.throws(() => parseMonth('2024/01', 'from'), /--from/);
		assert.throws(() => parseMonth('202401', 'from'), /yyyy-MM/);
	});
});

describe('toLocalDate', () => {
	it('日本時間の日付にする（UTC では前月末でも日本時間で月初なら月初になる）', () => {
		// 2024-02-29T15:30Z = 2024-03-01 00:30 JST
		assert.equal(toLocalDate(timestamp('2024-02-29T15:30:00Z')), '2024-03-01');
		assert.equal(toLocalDate(timestamp('2024-02-29T14:59:59Z')), '2024-02-29');
	});

	it('Date もそのまま受け付ける', () => {
		assert.equal(toLocalDate(new Date('2023-05-10T03:00:00Z')), '2023-05-10');
	});

	it('日付として読めない値は null', () => {
		assert.equal(toLocalDate(undefined), null);
		assert.equal(toLocalDate('2024-01-01'), null);
		assert.equal(toLocalDate(new Date('invalid')), null);
	});
});

describe('toPrice', () => {
	it('マイナスや 0 も捨てない', () => {
		assert.equal(toPrice(-11011), -11011);
		assert.equal(toPrice(0), 0);
		assert.equal(toPrice(1200), 1200);
	});

	it('数値の文字列は数値にし、読めない値は null', () => {
		assert.equal(toPrice('980'), 980);
		assert.equal(toPrice(''), null);
		assert.equal(toPrice('abc'), null);
		assert.equal(toPrice(null), null);
		assert.equal(toPrice(Number.NaN), null);
	});
});

describe('toBookRows', () => {
	const base = {
		groupNames: new Map([['g1', '我が家']]),
		payerNames: new Map([['uid-a', '太郎']]),
		categoryLabels: { food_expenses: '食費', another_expense: 'その他' },
		jointLabel: '共同'
	};

	it('明細を CSV の行に変換する', () => {
		const { rows, warnings } = toBookRows({
			...base,
			books: [
				book('b1', {
					group_id: 'g1',
					book_id: 'b1',
					date: timestamp('2024-01-05T01:00:00Z'),
					price: 1500,
					cateory: 'food_expenses',
					payer: 'uid-a',
					memo: 'スーパー'
				})
			]
		});

		assert.deepEqual(warnings, []);
		assert.deepEqual(rows, [
			{
				group_id: 'g1',
				group_name: '我が家',
				book_id: 'b1',
				date: '2024-01-05',
				cateory: 'food_expenses',
				category_label: '食費',
				price: 1500,
				payer: 'uid-a',
				payer_name: '太郎',
				memo: 'スーパー'
			}
		]);
	});

	it('共同の支払者・未設定のカテゴリー・未知のカテゴリーを区別して出す', () => {
		const { rows } = toBookRows({
			...base,
			books: [
				book('b1', { date: timestamp('2024-01-01T00:00:00Z'), payer: 'joint' }),
				book('b2', {
					date: timestamp('2024-01-02T00:00:00Z'),
					cateory: 'new_expense',
					payer: 'uid-unknown'
				})
			]
		});

		assert.equal(rows[0].payer_name, '共同');
		assert.equal(rows[0].cateory, UNSET_CATEGORY);
		assert.equal(rows[0].category_label, UNSET_CATEGORY);
		assert.equal(rows[1].cateory, 'new_expense');
		assert.equal(rows[1].category_label, 'new_expense');
		assert.equal(rows[1].payer_name, '');
	});

	it('typo を直した category フィールドも読める', () => {
		const { rows } = toBookRows({
			...base,
			books: [
				book('b1', {
					date: timestamp('2024-01-01T00:00:00Z'),
					category: 'food_expenses'
				})
			]
		});
		assert.equal(rows[0].cateory, 'food_expenses');
	});

	it('group_id / book_id が無ければドキュメントのパスの値を使う', () => {
		const { rows } = toBookRows({
			...base,
			books: [book('doc-1', { date: timestamp('2024-01-01T00:00:00Z') })]
		});
		assert.equal(rows[0].group_id, 'g1');
		assert.equal(rows[0].book_id, 'doc-1');
	});

	it('期間とグループで絞り込む（月は日本時間で判定）', () => {
		const books = [
			// 2023-12-31 23:00 JST → 対象外
			book('b1', { date: timestamp('2023-12-31T14:00:00Z') }),
			// 2024-01-01 00:30 JST（UTC では 2023-12-31）→ 対象
			book('b2', { date: timestamp('2023-12-31T15:30:00Z') }),
			book('b3', { date: timestamp('2024-02-29T10:00:00Z') }),
			// 2024-03-01 00:30 JST → 対象外
			book('b4', { date: timestamp('2024-02-29T15:30:00Z') }),
			book('b5', { date: timestamp('2024-01-10T00:00:00Z') }, 'g2')
		];

		const { rows } = toBookRows({
			...base,
			books,
			from: '2024-01',
			to: '2024-02',
			groupId: 'g1'
		});
		assert.deepEqual(
			rows.map((row) => row.book_id),
			['b2', 'b3']
		);
	});

	it('日付が読めない明細は警告し、期間指定時は除外する', () => {
		const books = [book('b1', { price: 100 })];

		const all = toBookRows({ ...base, books });
		assert.equal(all.rows.length, 1);
		assert.equal(all.rows[0].date, null);
		assert.match(all.warnings[0], /groups\/g1\/books\/b1/);

		const filtered = toBookRows({ ...base, books, from: '2024-01' });
		assert.equal(filtered.rows.length, 0);
		assert.equal(filtered.warnings.length, 1);
	});

	it('金額が読めない明細は空で出して警告する。警告にメモは含めない', () => {
		const { rows, warnings } = toBookRows({
			...base,
			books: [
				book('b1', {
					date: timestamp('2024-01-01T00:00:00Z'),
					price: 'abc',
					memo: '秘密のメモ'
				})
			]
		});
		assert.equal(rows[0].price, null);
		assert.equal(warnings.length, 1);
		assert.doesNotMatch(warnings[0], /秘密のメモ/);
	});

	it('日付→グループ→ID の順に並べ、日付の無いものは末尾にする', () => {
		const { rows } = toBookRows({
			...base,
			books: [
				book('b3', {}),
				book('b2', { date: timestamp('2024-01-02T00:00:00Z') }),
				book('b1', { date: timestamp('2024-01-02T00:00:00Z') }, 'g0'),
				book('b0', { date: timestamp('2024-01-01T00:00:00Z') })
			]
		});
		assert.deepEqual(
			rows.map((row) => row.book_id),
			['b0', 'b1', 'b2', 'b3']
		);
	});
});

describe('escapeCsvField', () => {
	it('カンマ・ダブルクォート・改行・前後の空白を含む値はクォートする', () => {
		assert.equal(escapeCsvField('a,b'), '"a,b"');
		assert.equal(escapeCsvField('say "hi"'), '"say ""hi"""');
		assert.equal(escapeCsvField('1行目\n2行目'), '"1行目\n2行目"');
		assert.equal(escapeCsvField(' 前後 '), '" 前後 "');
		assert.equal(escapeCsvField('普通'), '普通');
	});

	it('null / undefined は空にする', () => {
		assert.equal(escapeCsvField(null), '');
		assert.equal(escapeCsvField(undefined), '');
	});

	it('文字列は数式として解釈される先頭文字を無効化する', () => {
		assert.equal(escapeCsvField('=HYPERLINK("x")'), `"'=HYPERLINK(""x"")"`);
		assert.equal(escapeCsvField('+81'), "'+81");
		assert.equal(escapeCsvField('-300'), "'-300");
		assert.equal(escapeCsvField('@foo'), "'@foo");
		// ' を付けると先頭が空白でなくなるため、クォートは不要
		assert.equal(escapeCsvField('\tfoo'), "'\tfoo");
	});

	it('数値のマイナスはそのまま', () => {
		assert.equal(escapeCsvField(-11011), '-11011');
	});
});

describe('toCsv', () => {
	it('ヘッダーと行を CRLF 区切りで出す', () => {
		const csv = toCsv([
			{
				group_id: 'g1',
				group_name: '我が家',
				book_id: 'b1',
				date: '2024-01-05',
				cateory: 'food_expenses',
				category_label: '食費',
				price: -300,
				payer: 'joint',
				payer_name: '共同',
				memo: '返品, 返金'
			}
		]);
		assert.equal(
			csv,
			`${COLUMNS.join(',')}\r\n` +
				'g1,我が家,b1,2024-01-05,food_expenses,食費,-300,joint,共同,"返品, 返金"\r\n'
		);
	});

	it('メモ以外の列（カテゴリー・支払者・ID など）の文字列も数式を無効化し、金額はそのまま', () => {
		const csv = toCsv([
			{
				group_id: '=g',
				group_name: '+name',
				book_id: '@b',
				date: '2024-01-05',
				cateory: '=HYPERLINK("http://example.com")',
				category_label: '=HYPERLINK("http://example.com")',
				price: -300,
				payer: '=1+1',
				payer_name: '-x',
				memo: 'ok'
			}
		]);
		assert.equal(
			csv.split('\r\n')[1],
			`'=g,'+name,'@b,2024-01-05,"'=HYPERLINK(""http://example.com"")","'=HYPERLINK(""http://example.com"")",-300,'=1+1,'-x,ok`
		);
	});

	it('Firestore に任意の値が書かれていても、変換後の行は数式にならない', () => {
		const { rows } = toBookRows({
			books: [
				{
					id: 'b1',
					groupId: 'g1',
					data: {
						date: { toDate: () => new Date('2024-01-01T00:00:00Z') },
						// 金額は文字列で書かれていても数値に変換される
						price: '-500',
						cateory: '=cmd',
						payer: '@payer'
					}
				}
			]
		});
		const line = toCsv(rows).split('\r\n')[1];
		assert.equal(line, "g1,,b1,2024-01-01,'=cmd,'=cmd,-500,'@payer,,");
	});

	it('明細が無くてもヘッダーは出す', () => {
		assert.equal(toCsv([]), `${COLUMNS.join(',')}\r\n`);
	});
});
