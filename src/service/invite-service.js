import { doc, getDoc } from 'firebase/firestore';
import { getAuth } from 'firebase/auth';
import md5 from 'crypto-js/md5';

import { db } from '@/firebase';
import { commitInviteReply } from '@/service/invite-reply';

// 自分宛ての招待に返答する（type: 'accept' | 'reject'）
const replyInvite = async ({ groupId, type }) => {
	if (!groupId) throw new Error('groupId is required');

	const { currentUser } = getAuth();
	// 招待のドキュメント ID は被招待者のメールアドレスの md5（ルールでも同じ値で照合する）
	const inviteId = md5(currentUser.email).toString();

	// 画面に表示している値ではなく、Firestore 上の最新の内容で書き込む。
	// ルールが招待・ユーザー情報との完全一致を検証するため、converter は通さず生データを使う
	const inviteSnap = await getDoc(
		doc(db, 'groups', groupId, 'invites', inviteId)
	);
	if (!inviteSnap.exists()) throw new Error('invite not found');

	let user = null;
	if (type === 'accept') {
		const userSnap = await getDoc(doc(db, 'users', currentUser.uid));
		if (!userSnap.exists()) throw new Error('user not found');
		user = userSnap.data();
	}

	await commitInviteReply(db, {
		groupId,
		inviteId,
		invite: inviteSnap.data(),
		user,
		type
	});
};

// eslint-disable-next-line import/prefer-default-export
export { replyInvite };
