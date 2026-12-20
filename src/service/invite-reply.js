// 招待への返答（承認・拒否）を 1 回の batch で書き込む。
// 以前は Cloud Functions の replyInvite（Admin SDK のトランザクション）で行っていたが、
// Firestore のセキュリティルールで正しさを検証する方式に置き換えた（firestore.rules 参照）。
//
// ルールのテスト（tests/rules/）から本番と同じ処理を呼べるよう、
// アプリの Firebase 初期化（@/firebase）には依存せず、db を引数で受け取る。
import { doc, writeBatch } from 'firebase/firestore';

export const INVITE_REPLY_TYPES = ['accept', 'reject'];

// 招待履歴のドキュメント ID。ルールの existsAfter() で「同じ batch で履歴も作られたか」を
// 確認できるよう、自動採番ではなく招待から決まる値にしている。
// created_at を持たない古い招待は 0 として扱う（ルール側も同じ扱い）
export const inviteHistoryId = (inviteId, invite) =>
	`${inviteId}_${invite.created_at ?? 0}`;

// invite: groups/{groupId}/invites/{inviteId} の生データ（スネークケースのまま）
// user: 返答するユーザーの users/{uid} の生データ（承認時のみ使う）
export const commitInviteReply = async (
	db,
	{ groupId, inviteId, invite, user, type }
) => {
	if (!INVITE_REPLY_TYPES.includes(type))
		throw new Error(`unsupported invite reply type: ${type}`);

	const groupPath = ['groups', groupId];
	const batch = writeBatch(db);

	if (type === 'accept')
		batch.set(doc(db, ...groupPath, 'member_users', inviteId), {
			id: user.id,
			email: user.email,
			first_name: user.first_name,
			last_name: user.last_name,
			logo_uri: user.logo_uri,
			group_id: groupId
		});

	batch.delete(doc(db, ...groupPath, 'invites', inviteId));
	// 履歴は招待の内容をそのまま写し、status だけを足す（ルールで一致を検証している）
	batch.set(
		doc(
			db,
			...groupPath,
			'invite_histories',
			inviteHistoryId(inviteId, invite)
		),
		{ ...invite, status: type }
	);

	await batch.commit();
};
