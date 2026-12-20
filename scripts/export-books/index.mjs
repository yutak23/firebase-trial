// 家計簿の明細を Firestore から一括で取り出し、スプレッドシートに取り込む CSV に書き出す。
// BigQuery エクスポート（拡張機能）の代わり。使い方は README の「家計簿データの抽出」を参照。
import { parseArgs } from 'node:util';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { deleteApp, initializeApp } from 'firebase-admin/app';
import { getFirestore } from 'firebase-admin/firestore';

import { parseMonth, toBookRows, toCsv } from './transform.mjs';

const ROOT = path.resolve(
	path.dirname(fileURLToPath(import.meta.url)),
	'..',
	'..'
);
const EXPORT_DIR = path.join(ROOT, 'export');

const USAGE = `家計簿の明細を CSV に書き出す

使い方:
  yarn export:books [--from yyyy-MM] [--to yyyy-MM] [--group <groupId>] [--out <path>] [--project <projectId>]

オプション:
  --from      この月以降の明細だけを出す（日本時間で判定）
  --to        この月までの明細だけを出す（日本時間で判定）
  --group     指定したグループの明細だけを出す
  --out       出力先（既定: export/books.csv）
  --project   Firebase プロジェクト ID（既定: .firebaserc の default）
  -h, --help  この説明を表示する

事前に gcloud auth application-default login でログインしておくこと。
FIRESTORE_EMULATOR_HOST を設定するとエミュレータから読む。`;

const readJson = async (file) =>
	JSON.parse(await readFile(path.join(ROOT, file), 'utf8'));

const resolveProjectId = async (cliValue) => {
	if (cliValue) return cliValue;
	if (process.env.GOOGLE_CLOUD_PROJECT) return process.env.GOOGLE_CLOUD_PROJECT;

	const firebaserc = await readJson('.firebaserc');
	const projectId = firebaserc?.projects?.default;
	if (!projectId)
		throw new Error(
			'プロジェクト ID が分かりません。--project で指定してください'
		);
	return projectId;
};

// 明細は家計の情報なので、public リポジトリに誤ってコミットされない場所かを確認する
const warnIfCommittable = (outPath) => {
	const inRepo = !path.relative(ROOT, outPath).startsWith('..');
	const inExportDir = !path.relative(EXPORT_DIR, outPath).startsWith('..');
	if (inRepo && !inExportDir)
		console.warn(
			`[注意] 出力先がリポジトリ内の export/ 以外です。コミットしないよう注意してください: ${outPath}`
		);
};

const hintFor = (error) => {
	const message = String(error?.message ?? '');
	if (message.includes('default credentials'))
		return 'gcloud auth application-default login でログインしてから実行してください';
	if (message.includes('quota project'))
		return 'gcloud auth application-default set-quota-project <プロジェクトID> を実行してください';
	if (error?.code === 7 || message.includes('PERMISSION_DENIED'))
		return 'ログイン中のアカウントにプロジェクトの Firestore を読む権限があるか確認してください';
	return null;
};

const main = async () => {
	const { values } = parseArgs({
		options: {
			from: { type: 'string' },
			to: { type: 'string' },
			group: { type: 'string' },
			out: { type: 'string', default: path.join('export', 'books.csv') },
			project: { type: 'string' },
			help: { type: 'boolean', short: 'h' }
		}
	});

	if (values.help) {
		console.log(USAGE);
		return;
	}

	const from = parseMonth(values.from, 'from');
	const to = parseMonth(values.to, 'to');
	if (from && to && from > to)
		throw new Error(`--from（${from}）が --to（${to}）より後になっています`);

	const projectId = await resolveProjectId(values.project);
	const locale = await readJson('src/locales/ja.json');
	const { category: categoryLabels, member } =
		locale.groups.add_book_data_dialog;

	const emulatorHost = process.env.FIRESTORE_EMULATOR_HOST;
	console.log(
		`読み込み元: ${projectId}${emulatorHost ? `（エミュレータ ${emulatorHost}）` : ''}`
	);

	// 認証情報を渡さないとアプリケーションのデフォルト認証情報（ADC）が使われる。
	// FIRESTORE_EMULATOR_HOST が設定されていればエミュレータに接続する
	const app = initializeApp({ projectId }, 'export-books');
	const db = getFirestore(app);
	try {
		const [groupsSnap, usersSnap, booksSnap] = await Promise.all([
			db.collection('groups').get(),
			db.collection('users').get(),
			db.collectionGroup('books').get()
		]);

		const groupNames = new Map(
			groupsSnap.docs.map((doc) => [doc.id, doc.get('name') ?? ''])
		);
		// 家計簿の画面と同じく、支払者は名（first_name）で表示する
		const payerNames = new Map(
			usersSnap.docs.map((doc) => [doc.id, doc.get('first_name') ?? ''])
		);
		const books = booksSnap.docs
			// groups/{groupId}/books/{bookId} 以外に同名のコレクションができても混ざらないようにする
			.filter((doc) => doc.ref.parent.parent?.parent?.id === 'groups')
			.map((doc) => ({
				id: doc.id,
				groupId: doc.ref.parent.parent.id,
				data: doc.data()
			}));

		const { rows, warnings } = toBookRows({
			books,
			groupNames,
			payerNames,
			categoryLabels,
			jointLabel: member.joint,
			from,
			to,
			groupId: values.group ?? null
		});

		const outPath = path.resolve(process.cwd(), values.out);
		warnIfCommittable(outPath);
		await mkdir(path.dirname(outPath), { recursive: true });
		await writeFile(outPath, toCsv(rows), 'utf8');

		const dates = rows.map((row) => row.date).filter((date) => date !== null);
		console.log(`出力先: ${outPath}`);
		console.log(`明細: ${rows.length} 件（読み込み ${books.length} 件）`);
		if (dates.length > 0)
			console.log(`期間: ${dates[0]} 〜 ${dates[dates.length - 1]}`);
		if (warnings.length > 0) {
			console.warn(`警告: ${warnings.length} 件`);
			warnings.forEach((warning) => console.warn(`  - ${warning}`));
		}
	} finally {
		await deleteApp(app);
	}
};

main().catch((error) => {
	console.error(`エラー: ${error.message}`);
	const hint = hintFor(error);
	if (hint) console.error(hint);
	process.exitCode = 1;
});
