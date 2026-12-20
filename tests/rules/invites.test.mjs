// 招待への返答（承認・拒否）と、それに関わる Firestore セキュリティルールのテスト。
// Firestore エミュレータ上で実行する（yarn test:rules）。
import { after, before, beforeEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import {
	assertFails,
	assertSucceeds,
	initializeTestEnvironment
} from '@firebase/rules-unit-testing';
import {
	doc,
	getDoc,
	runTransaction,
	setDoc,
	writeBatch,
	collection
} from 'firebase/firestore';

import {
	commitInviteReply,
	inviteHistoryId
} from '../../src/service/invite-reply.js';

const md5 = (value) => createHash('md5').update(value).digest('hex');

const GROUP_ID = 'g1';
const CREATED_AT = 1700000000;

const inviter = {
	id: 'uid-a',
	email: 'a@example.com',
	first_name: '太郎',
	last_name: '山田',
	logo_uri: 'https://example.com/a.png',
	owner_group_count: 1
};
const invitee = {
	id: 'uid-b',
	email: 'b@example.com',
	first_name: '花子',
	last_name: '佐藤',
	logo_uri: 'https://example.com/b.png',
	owner_group_count: 0
};
const stranger = {
	id: 'uid-c',
	email: 'c@example.com',
	first_name: '次郎',
	last_name: '鈴木',
	logo_uri: 'https://example.com/c.png',
	owner_group_count: 0
};

const INVITEE_ID = md5(invitee.email);

const invite = {
	group_id: GROUP_ID,
	group_name: 'テスト家',
	invited_user_email: invitee.email,
	inviter_uid: inviter.id,
	inviter_first_name: inviter.first_name,
	inviter_last_name: inviter.last_name,
	inviter_logo_uri: inviter.logo_uri,
	created_at: CREATED_AT
};

const toMember = (user) => ({
	id: user.id,
	email: user.email,
	first_name: user.first_name,
	last_name: user.last_name,
	logo_uri: user.logo_uri,
	group_id: GROUP_ID
});

let testEnv;

const dbAs = (user) =>
	testEnv.authenticatedContext(user.id, { email: user.email }).firestore();

const seed = async (fn) =>
	testEnv.withSecurityRulesDisabled(async (context) => fn(context.firestore()));

const readAsAdmin = async (path) => {
	let data;
	await seed(async (db) => {
		const snap = await getDoc(doc(db, path));
		data = snap.exists() ? snap.data() : null;
	});
	return data;
};

const invitePath = `groups/${GROUP_ID}/invites/${INVITEE_ID}`;
const memberPath = (user) =>
	`groups/${GROUP_ID}/member_users/${md5(user.email)}`;
const historyPath = (inv = invite) =>
	`groups/${GROUP_ID}/invite_histories/${inviteHistoryId(INVITEE_ID, inv)}`;

before(async () => {
	testEnv = await initializeTestEnvironment({
		projectId: 'demo-rules-test',
		firestore: { rules: await readFile('firestore.rules', 'utf8') }
	});
});

after(async () => {
	await testEnv?.cleanup();
});

beforeEach(async () => {
	await testEnv.clearFirestore();
	await seed(async (db) => {
		await Promise.all(
			[inviter, invitee, stranger].map((user) =>
				setDoc(doc(db, 'users', user.id), user)
			)
		);
		await setDoc(doc(db, 'groups', GROUP_ID), {
			name: 'テスト家',
			created_by: inviter.id
		});
		await setDoc(doc(db, memberPath(inviter)), toMember(inviter));
		await setDoc(doc(db, invitePath), invite);
	});
});

describe('返答の前の読み取り（invite-service.js が行うもの）', () => {
	it('被招待者は自分宛ての招待と自分のユーザー情報を直接読める', async () => {
		const db = dbAs(invitee);
		await assertSucceeds(getDoc(doc(db, invitePath)));
		await assertSucceeds(getDoc(doc(db, 'users', invitee.id)));
	});

	it('招待されていないユーザーは他人宛ての招待を読めない', async () => {
		await assertFails(getDoc(doc(dbAs(stranger), invitePath)));
	});
});

describe('招待への返答（commitInviteReply）', () => {
	it('被招待者は承認でき、メンバー追加・招待削除・承認の履歴作成が行われる', async () => {
		await assertSucceeds(
			commitInviteReply(dbAs(invitee), {
				groupId: GROUP_ID,
				inviteId: INVITEE_ID,
				invite,
				user: invitee,
				type: 'accept'
			})
		);

		assert.deepEqual(await readAsAdmin(memberPath(invitee)), toMember(invitee));
		assert.equal(await readAsAdmin(invitePath), null);
		assert.deepEqual(await readAsAdmin(historyPath()), {
			...invite,
			status: 'accept'
		});
	});

	it('被招待者は拒否でき、メンバーには追加されない', async () => {
		await assertSucceeds(
			commitInviteReply(dbAs(invitee), {
				groupId: GROUP_ID,
				inviteId: INVITEE_ID,
				invite,
				user: null,
				type: 'reject'
			})
		);

		assert.equal(await readAsAdmin(memberPath(invitee)), null);
		assert.equal(await readAsAdmin(invitePath), null);
		assert.deepEqual(await readAsAdmin(historyPath()), {
			...invite,
			status: 'reject'
		});
	});

	it('created_at を持たない古い招待も承認できる（履歴 ID は _0）', async () => {
		const { created_at: _, ...oldInvite } = invite;
		await seed((db) => setDoc(doc(db, invitePath), oldInvite));

		await assertSucceeds(
			commitInviteReply(dbAs(invitee), {
				groupId: GROUP_ID,
				inviteId: INVITEE_ID,
				invite: oldInvite,
				user: invitee,
				type: 'accept'
			})
		);
		assert.ok(historyPath(oldInvite).endsWith(`${INVITEE_ID}_0`));
		assert.deepEqual(await readAsAdmin(historyPath(oldInvite)), {
			...oldInvite,
			status: 'accept'
		});
	});

	it('招待されていないユーザーは他人の招待で参加できない', async () => {
		await assertFails(
			commitInviteReply(dbAs(stranger), {
				groupId: GROUP_ID,
				inviteId: INVITEE_ID,
				invite,
				user: invitee,
				type: 'accept'
			})
		);
		// 自分の ID でメンバーになろうとしても招待が無いので失敗する
		await assertFails(
			commitInviteReply(dbAs(stranger), {
				groupId: GROUP_ID,
				inviteId: md5(stranger.email),
				invite,
				user: stranger,
				type: 'accept'
			})
		);
		assert.notEqual(await readAsAdmin(invitePath), null);
	});
});

describe('招待への返答のルール（不正な書き込み）', () => {
	const batchAs = (user) => {
		const db = dbAs(user);
		return { db, batch: writeBatch(db) };
	};

	it('招待を消さずにメンバーだけ追加することはできない', async () => {
		const { db, batch } = batchAs(invitee);
		batch.set(doc(db, memberPath(invitee)), toMember(invitee));
		await assertFails(batch.commit());
	});

	it('履歴を作らずに招待だけ削除することはできない', async () => {
		const { db, batch } = batchAs(invitee);
		batch.delete(doc(db, invitePath));
		await assertFails(batch.commit());
	});

	it('メンバーに追加せずに承認の履歴を作ることはできない', async () => {
		const { db, batch } = batchAs(invitee);
		batch.delete(doc(db, invitePath));
		batch.set(doc(db, historyPath()), { ...invite, status: 'accept' });
		await assertFails(batch.commit());
	});

	it('メンバーに追加しながら拒否の履歴を作ることはできない', async () => {
		const { db, batch } = batchAs(invitee);
		batch.set(doc(db, memberPath(invitee)), toMember(invitee));
		batch.delete(doc(db, invitePath));
		batch.set(doc(db, historyPath()), { ...invite, status: 'reject' });
		await assertFails(batch.commit());
	});

	it('メンバーの氏名などをユーザー情報と違う値にすることはできない', async () => {
		await assertFails(
			commitInviteReply(dbAs(invitee), {
				groupId: GROUP_ID,
				inviteId: INVITEE_ID,
				invite,
				user: { ...invitee, first_name: '偽名' },
				type: 'accept'
			})
		);
	});

	it('メンバーに余計なフィールドを付けることはできない', async () => {
		const { db, batch } = batchAs(invitee);
		batch.set(doc(db, memberPath(invitee)), {
			...toMember(invitee),
			role: 'owner'
		});
		batch.delete(doc(db, invitePath));
		batch.set(doc(db, historyPath()), { ...invite, status: 'accept' });
		await assertFails(batch.commit());
	});

	it('履歴の内容を招待と違う値にすることはできない', async () => {
		await assertFails(
			commitInviteReply(dbAs(invitee), {
				groupId: GROUP_ID,
				inviteId: INVITEE_ID,
				invite: { ...invite, group_name: '書き換え' },
				user: invitee,
				type: 'accept'
			})
		);

		const { db, batch } = batchAs(invitee);
		batch.delete(doc(db, invitePath));
		batch.set(doc(db, historyPath()), {
			...invite,
			status: 'reject',
			extra: 'x'
		});
		await assertFails(batch.commit());
	});

	it('履歴のドキュメント ID が規則と違うと失敗する', async () => {
		const { db, batch } = batchAs(invitee);
		batch.delete(doc(db, invitePath));
		batch.set(doc(db, `groups/${GROUP_ID}/invite_histories/${INVITEE_ID}_1`), {
			...invite,
			status: 'reject'
		});
		await assertFails(batch.commit());
	});

	it('status は accept / reject 以外にできない', async () => {
		const { db, batch } = batchAs(invitee);
		batch.delete(doc(db, invitePath));
		batch.set(doc(db, historyPath()), { ...invite, status: 'pending' });
		await assertFails(batch.commit());
	});

	it('既存の履歴を書き換えることはできない', async () => {
		await commitInviteReply(dbAs(invitee), {
			groupId: GROUP_ID,
			inviteId: INVITEE_ID,
			invite,
			user: null,
			type: 'reject'
		});
		await assertFails(
			setDoc(doc(dbAs(invitee), historyPath()), { ...invite, status: 'accept' })
		);
	});

	it('招待者（グループのメンバー）でも招待を削除することはできない', async () => {
		const { db, batch } = batchAs(inviter);
		batch.delete(doc(db, invitePath));
		await assertFails(batch.commit());
	});
});

describe('招待の作成', () => {
	const newInvite = (email) => ({
		...invite,
		invited_user_email: email,
		created_at: CREATED_AT + 1
	});

	it('グループのメンバーは created_at 付きで招待を作成できる', async () => {
		const email = 'd@example.com';
		await assertSucceeds(
			setDoc(
				doc(dbAs(inviter), `groups/${GROUP_ID}/invites/${md5(email)}`),
				newInvite(email)
			)
		);
	});

	it('created_at が無い、または整数でない招待は作成できない', async () => {
		const email = 'd@example.com';
		const ref = doc(dbAs(inviter), `groups/${GROUP_ID}/invites/${md5(email)}`);
		const { created_at: _, ...withoutCreatedAt } = newInvite(email);
		await assertFails(setDoc(ref, withoutCreatedAt));
		await assertFails(
			setDoc(ref, { ...newInvite(email), created_at: '1700000001' })
		);
	});
});

describe('グループ作成（既存のフロー）', () => {
	it('作成者は同じトランザクションで自分をメンバーに追加できる', async () => {
		const db = dbAs(stranger);
		const groupRef = doc(collection(db, 'groups'));

		await assertSucceeds(
			runTransaction(db, async (transaction) => {
				const userRef = doc(db, 'users', stranger.id);
				const userSnap = await transaction.get(userRef);
				transaction
					.set(groupRef, { name: '新しいグループ', created_by: stranger.id })
					.set(doc(db, groupRef.path, 'member_users', md5(stranger.email)), {
						...toMember(stranger),
						group_id: groupRef.id
					});
				transaction.update(userRef, {
					owner_group_count: userSnap.data().owner_group_count + 1
				});
			})
		);
	});
});
