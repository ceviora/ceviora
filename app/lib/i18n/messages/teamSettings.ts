// チームの管理の画面（app/dashboard/settings/team/**）の文言。API の拒否の文言（英語）は errors の対応表で訳す。
const ja = {
  title: 'チームの管理',
  description:
    'チーム名の変更、メンバーの招待・役割の変更・削除、チームの作成と削除ができます。',
  breadcrumb: 'パンくず',
  selfRole:
    '自分の役割はここでは変えられません（誤って自分を降格しないため）。変更が必要なときは、別のオーナーが行います。',
  loading: 'チームを読み込んでいます',
  noTeams: '所属しているチームがありません。',
  noTeamsAdmin: 'チームを作成するか、招待を受けて参加してください。',
  noTeamsUser:
    'チームを作成できるのは管理者です。チームのオーナーまたは管理者から招待を受けて参加してください。',
  yourRole: 'このチームでのあなたの役割: {role}',

  roles: {
    OWNER: 'オーナー',
    ADMIN: '管理者',
    MEMBER: 'メンバー',
    VIEWER: '閲覧者',
  },

  // チーム名
  nameTitle: 'チーム名',
  nameLabel: 'チーム名',
  nameHint: '2 文字以上 100 文字以下です。',
  nameSave: '名前を保存',
  nameSaving: '保存しています…',
  nameSaved: 'チーム名を保存しました。',
  nameReadOnly: 'チーム名を変えられるのは、チームのオーナーまたは管理者です。',
  nameInvalid: 'チーム名は 2 文字以上 100 文字以下で入力してください。',

  // メンバー
  membersTitle: 'メンバー',
  membersCaption: 'チーム {team} のメンバー（{count} 人）',
  colName: '名前',
  colEmail: 'メール',
  colRole: '役割',
  colJoined: '追加日',
  colActions: '操作',
  you: 'あなた',
  noName: '名前未設定',
  roleOf: '{name} の役割',
  roleChanged: '{name} の役割を {role} に変更しました。',
  roleChange: '役割を変更',
  roleChangeLabel: '{name} の役割を変更',
  roleChanging: '変更しています…',
  roleChangingLabel: '{name} の役割を変更しています…',
  remove: '外す',
  removeAria: '{name} をチームから外す',
  leave: '抜ける',
  leaveAria: 'チーム {team} を抜ける',
  noActions: '操作できません',
  membersReadOnly:
    'メンバーの役割の変更と削除ができるのは、チームのオーナーまたは管理者です。自分がチームを抜けることはできます。',
  ownerOnly:
    'オーナーの役割の変更とオーナーの削除は、チームのオーナーだけができます。',
  membersEmpty: 'メンバーがいません。',

  // 外す・抜ける
  removeTitle: 'メンバーを外しますか',
  removeBody:
    '{name}（{email}）をチーム {team} から外します。このチームの画面を見られなくなります。もう一度参加するには招待が必要です。',
  leaveTitle: 'チームを抜けますか',
  leaveBody:
    'チーム {team} を抜けます。このチームの画面を見られなくなります。もう一度参加するには招待が必要です。',
  removeConfirm: '外す',
  leaveConfirm: '抜ける',
  removed: '{name} をチームから外しました。',
  left: 'チーム {team} を抜けました。',
  cancel: 'キャンセル',

  // 招待
  inviteTitle: 'メンバーを招待',
  inviteEmail: 'メールアドレス',
  inviteRole: '役割',
  inviteSend: '招待を送る',
  inviteSending: '送っています…',
  inviteHint:
    '相手に招待のメールを送ります。招待できるのは、このインスタンスにアカウントのある人だけです。相手が承認すると、メンバーに加わります。',
  inviteSent: '{email} に招待を送りました。',
  inviteInvalid: 'メールアドレスの形式が正しくありません。',
  inviteReadOnly:
    'メンバーを招待できるのは、チームのオーナーまたは管理者です。',

  // 承認待ちの招待
  pendingTitle: '承認待ちの招待',
  pendingCaption: 'チーム {team} の承認待ちの招待（{count} 件）',
  colExpires: '有効期限',
  pendingResend: '再送',
  pendingResending: '再送しています…',
  pendingCancel: '取り消し',
  pendingResendLabel: '{email} への招待を再送',
  pendingCancelLabel: '{email} への招待を取り消し',
  pendingResent:
    '{email} に招待を再送しました。以前のリンクは使えなくなります。',
  pendingCancelled: '{email} への招待を取り消しました。',

  // チームの作成
  createTitle: 'チームを作成',
  createName: '新しいチームの名前',
  createSlug: 'スラッグ',
  createSlugHint:
    '英小文字・数字・ハイフンで 2 文字以上 50 文字以下です。他のチームと重複できません。',
  createSubmit: 'チームを作成',
  creating: '作成しています…',
  created: 'チーム {team} を作成しました。あなたがオーナーです。',
  createSlugInvalid:
    'スラッグは英小文字・数字・ハイフンで 2 文字以上 50 文字以下にしてください。',
  createAdminOnly: 'チームを作成できるのは管理者です。',

  // チームの削除
  dangerTitle: 'チームの削除',
  dangerBody:
    'チームを削除すると、メンバーはこのチームの画面を見られなくなります。プロジェクトの検知と対応の履歴は、30 日後に消えることがあり、元に戻せません。GitHub を接続している場合、GitHub 側のアプリは自動では外れません。不要なら GitHub の設定でアンインストールしてください。',
  dangerReadOnly: 'チームを削除できるのは、チームのオーナーだけです。',
  deleteOpen: 'チームを削除',
  deleteTitle: 'チームを削除しますか',
  deleteBody:
    'チーム {team} を削除します。メンバーはこのチームの画面を見られなくなります。プロジェクトの検知と対応の履歴は、30 日後に消えることがあり、元に戻せません。GitHub を接続している場合、GitHub 側のアプリは自動では外れません。不要なら GitHub の設定でアンインストールしてください。',
  deleteConfirmLabel:
    '確認のため、チーム名「{team}」をそのまま入力してください',
  deleteConfirm: '削除する',
  deleting: '削除しています…',
  deleted: 'チーム {team} を削除しました。',

  // エラー（API の拒否）
  errors: {
    invalid: '入力の内容が正しくありません。',
    unauthorized: 'ログインが切れました。もう一度ログインしてください。',
    forbidden: 'この操作をする権限がありません。',
    notFound: '対象が見つかりません。すでに変更されている可能性があります。',
    conflict: '他の変更と衝突しました。読み込み直してからやり直してください。',
    tooManyRequests:
      '短い時間に操作が多すぎます。招待は 1 人あたり 1 時間に 20 件までです。1 時間ほど待ってからもう一度お試しください。',
    failed: '操作に失敗しました。時間をおいてもう一度お試しください。',
    network: 'サーバーに接続できませんでした。',
    lastOwnerDemote:
      '最後のオーナーの役割は下げられません。先に別のオーナーを指定してください。',
    lastOwnerRemove:
      '最後のオーナーは外せません。先に別のオーナーを指定してください。',
    ownerOnly: 'この操作ができるのは、チームのオーナーだけです。',
    slugTaken: 'このスラッグはすでに使われています。',
    nameUnavailable: 'このチーム名は使えません。別の名前にしてください。',
    resendTooSoon:
      'この招待は少し前に送ったばかりです。5 分ほど待ってから再送してください。',
    alreadyMember: 'このユーザーはすでにチームのメンバーです。',
    alreadyInvited: 'このメールアドレスにはすでに招待を送っています。',
    inviteMailFailed:
      '招待のメールを送れませんでした。招待は作られていません。時間をおいてもう一度お試しください。',
    inviteMailNotConfigured:
      'このインスタンスは招待のメールを送る設定になっていません。管理者に連絡してください。',
    inviteNoAccount:
      'このメールアドレスのアカウントがありません。このインスタンスにアカウントのある人だけを招待できます。',
  },
};

const en: typeof ja = {
  title: 'Team management',
  description:
    'Rename the team, invite members, change their roles, remove them, and create or delete teams.',
  breadcrumb: 'Breadcrumb',
  selfRole:
    'Your own role cannot be changed here, to avoid demoting yourself by mistake. Another owner can change it.',
  loading: 'Loading teams',
  noTeams: 'You are not a member of any team.',
  noTeamsAdmin: 'Create a team, or accept an invitation to join one.',
  noTeamsUser:
    'Only administrators can create a team. Ask an owner or admin of a team to invite you.',
  yourRole: 'Your role in this team: {role}',

  roles: {
    OWNER: 'Owner',
    ADMIN: 'Admin',
    MEMBER: 'Member',
    VIEWER: 'Viewer',
  },

  nameTitle: 'Team name',
  nameLabel: 'Team name',
  nameHint: 'Between 2 and 100 characters.',
  nameSave: 'Save name',
  nameSaving: 'Saving…',
  nameSaved: 'The team name was saved.',
  nameReadOnly: 'Only a team owner or admin can rename the team.',
  nameInvalid: 'Enter a team name of 2 to 100 characters.',

  membersTitle: 'Members',
  membersCaption: 'Members of team {team} ({count})',
  colName: 'Name',
  colEmail: 'Email',
  colRole: 'Role',
  colJoined: 'Added',
  colActions: 'Actions',
  you: 'you',
  noName: 'No name set',
  roleOf: 'Role of {name}',
  roleChanged: 'Changed the role of {name} to {role}.',
  roleChange: 'Change role',
  roleChangeLabel: 'Change role of {name}',
  roleChanging: 'Changing role…',
  roleChangingLabel: 'Changing role of {name}…',
  remove: 'Remove',
  removeAria: 'Remove {name} from the team',
  leave: 'Leave',
  leaveAria: 'Leave team {team}',
  noActions: 'No actions available',
  membersReadOnly:
    'Only a team owner or admin can change roles and remove members. You can leave the team yourself.',
  ownerOnly: 'Only a team owner can change an owner role or remove an owner.',
  membersEmpty: 'There are no members.',

  removeTitle: 'Remove this member?',
  removeBody:
    '{name} ({email}) will be removed from team {team} and can no longer see its screens. An invitation is needed to join again.',
  leaveTitle: 'Leave this team?',
  leaveBody:
    'You will leave team {team} and can no longer see its screens. An invitation is needed to join again.',
  removeConfirm: 'Remove',
  leaveConfirm: 'Leave',
  removed: 'Removed {name} from the team.',
  left: 'You left team {team}.',
  cancel: 'Cancel',

  inviteTitle: 'Invite a member',
  inviteEmail: 'Email address',
  inviteRole: 'Role',
  inviteSend: 'Send invitation',
  inviteSending: 'Sending…',
  inviteHint:
    'An invitation email is sent. Only people who have an account on this instance can be invited. The person joins the team once they accept it.',
  inviteSent: 'Sent an invitation to {email}.',
  inviteInvalid: 'The email address is not valid.',
  inviteReadOnly: 'Only a team owner or admin can invite members.',

  pendingTitle: 'Pending invitations',
  pendingCaption: 'Pending invitations of team {team} ({count})',
  colExpires: 'Expires',
  pendingResend: 'Resend',
  pendingResending: 'Resending…',
  pendingCancel: 'Cancel',
  pendingResendLabel: 'Resend the invitation to {email}',
  pendingCancelLabel: 'Cancel the invitation to {email}',
  pendingResent:
    'Sent the invitation to {email} again. The earlier link no longer works.',
  pendingCancelled: 'Cancelled the invitation to {email}.',

  createTitle: 'Create a team',
  createName: 'New team name',
  createSlug: 'Slug',
  createSlugHint:
    'Lowercase letters, digits and hyphens, 2 to 50 characters. It must not be used by another team.',
  createSubmit: 'Create team',
  creating: 'Creating…',
  created: 'Created team {team}. You are its owner.',
  createSlugInvalid:
    'The slug must be 2 to 50 characters of lowercase letters, digits and hyphens.',
  createAdminOnly: 'Only administrators can create a team.',

  dangerTitle: 'Delete the team',
  dangerBody:
    'After the team is deleted, its members can no longer see its screens. The findings of its projects and the history of the responses can be removed after 30 days, and cannot be restored. If the team is connected to GitHub, the App stays installed there: uninstall it in the GitHub settings if you no longer need it.',
  dangerReadOnly: 'Only a team owner can delete the team.',
  deleteOpen: 'Delete team',
  deleteTitle: 'Delete this team?',
  deleteBody:
    'Team {team} will be deleted. Its members can no longer see its screens. The findings of its projects and the history of the responses can be removed after 30 days, and cannot be restored. If the team is connected to GitHub, the App stays installed there: uninstall it in the GitHub settings if you no longer need it.',
  deleteConfirmLabel: 'To confirm, type the team name "{team}" exactly',
  deleteConfirm: 'Delete',
  deleting: 'Deleting…',
  deleted: 'Deleted team {team}.',

  errors: {
    invalid: 'The input is not valid.',
    unauthorized: 'Your session has ended. Please sign in again.',
    forbidden: 'You do not have permission to do this.',
    notFound: 'The target was not found. It may have been changed already.',
    conflict: 'This conflicts with another change. Reload and try again.',
    tooManyRequests:
      'Too many requests. One person can send 20 invitations an hour. Wait about an hour and try again.',
    failed: 'The operation failed. Please wait a moment and try again.',
    network: 'Could not reach the server.',
    lastOwnerDemote:
      'The last owner cannot be demoted. Make someone else an owner first.',
    lastOwnerRemove:
      'The last owner cannot be removed. Make someone else an owner first.',
    ownerOnly: 'Only a team owner can do this.',
    slugTaken: 'This slug is already in use.',
    nameUnavailable: 'This team name is not available. Choose another name.',
    resendTooSoon:
      'This invitation was sent a moment ago. Wait about five minutes before resending it.',
    alreadyMember: 'This user is already a member of the team.',
    alreadyInvited: 'An invitation to this email address is already pending.',
    inviteMailFailed:
      'The invitation email could not be sent, so no invitation was created. Please try again later.',
    inviteMailNotConfigured:
      'This instance is not set up to send invitation emails. Contact an administrator.',
    inviteNoAccount:
      'There is no account for this email address. Only people who have an account on this instance can be invited.',
  },
};

const teamSettings = { ja, en };
export default teamSettings;
