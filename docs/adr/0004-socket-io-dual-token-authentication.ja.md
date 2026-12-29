[English](./0004-socket-io-dual-token-authentication.md) | 日本語

# ADR-0004: Socket.IO の二重トークン認証の構成

**Status**: Accepted  
**Date**: 2025-08-11  
**Author**: 00_PRINCIPAL_TECH_LEAD

## Context

Ceviora のセキュリティ監視プラットフォームは、次のためにリアルタイムの WebSocket 通信を必要とします。

- セキュリティアラートのライブ通知
- crawler の実行の監視
- チーム協働の機能
- ダッシュボードのリアルタイム更新

最初の実装では、Socket.IO の接続が "jwt malformed" エラーで失敗する重大な認証の不具合が起きました。調べると、httpOnly cookie による認証（安全だが JavaScript から読めない）と、WebSocket のハンドシェイクで token を送る Socket.IO の要件との間に、構成上の根本的な食い違いがありました。

## Problem Statement

1. **セキュリティ要件**: XSS を防ぐため、JWT は httpOnly cookie に保存しなければならない
2. **技術的な制約**: Socket.IO のクライアント側の JavaScript は httpOnly cookie を読めない
3. **失敗した方法**: 仮の文字列 'authenticated' を使うと JWT の検証に失敗した
4. **利用者への影響**: リアルタイムの機能が完全に壊れ、体験が下がった

## Decision

**二重トークン認証の方式**を採ります。

1. **主の認証（HTTP リクエスト）**
   - 通常の API リクエストには、これまでどおり httpOnly cookie を使う
   - token は `access_token`（`JWT_EXPIRES_IN`、既定 15 分）と `refresh_token`（30 日、絶対期限。`POST /api/auth/refresh` が回転させる。ADR-0027）
   - 更新 2026-11-15: 本番では cookie の名前が `__Host-access_token` / `__Host-refresh_token`（Secure、Path=/、Domain なし、HttpOnly、SameSite=Lax）で、兄弟のサブドメインが session を植え付けられない。各環境は、自分が書く名前だけを読む（本番は `__Host-`、それ以外は素の名前）。名前・属性・読み取り・削除は `app/api/_lib/auth/session-cookie.ts` だけにある。session を発行するのは、same-origin の browser の POST だけ（`SESSION_MINTING_PATHS`）
   - 更新 2026-11-16: refresh token は `POST /api/auth/refresh`（と logout、`proxy.ts`、ログイン画面）が読み、`Session` の行が裏にある。行は使うたびに回転し、logout・パスワード変更・再利用の検知で失効する（ADR-0027）
   - 従来の HTTP endpoint に最大のセキュリティ

2. **WebSocket 専用の token**
   - Socket.IO の接続のために、別の短命な JWT を発行する
   - token の種類は `{ type: 'websocket' }` で、通常の token と区別する
   - 有効期限は access token の期限と「今 + 1 時間」の早いほう（access token の `iat` を引き継ぐ。足りなければ browser が取り直す）
   - JSON のレスポンス body で返す（cookie では返さない）
   - React コンポーネントのメモリにだけ保持する

## Implementation Details

### Server-Side Changes

```typescript
// auth.ts - New WebSocket token functions
export function signWebSocketToken(payload: JwtPayload) {
  const secret = getEnv('JWT_SECRET');
  const expiresIn = '15m'; // Short-lived for security
  return jwt.sign({ ...payload, type: 'websocket' }, secret, {
    algorithm: 'HS256',
    expiresIn,
  });
}

// server.ts - Socket.IO authentication middleware
io.use(async (socket, next) => {
  const token = socket.handshake.auth.token;
  const decoded = jwt.verify(token, process.env.JWT_SECRET);

  // Verify this is a WebSocket token
  if (decoded.type !== 'websocket') {
    return next(new Error('Invalid token type'));
  }

  // Validate user exists
  const user = await prisma.user.findUnique({
    where: { id: decoded.sub },
  });

  if (!user) {
    return next(new Error('User not found'));
  }

  socket.data.userId = user.id;
  next();
});
```

### Client-Side Changes

```typescript
// AuthContext.tsx - Token management with auto-refresh
const [token, setToken] = useState<string | null>(null); // WebSocket token
const tokenRefreshTimeoutRef = useRef<NodeJS.Timeout>();

// Auto-refresh WebSocket token 2 minutes before expiry
if (data.wsToken) {
  tokenRefreshTimeoutRef.current = setTimeout(
    () => {
      refreshWsToken();
    },
    13 * 60 * 1000
  ); // 13 minutes
}

// useSocket.ts - Enhanced error handling
socket.on('connect_error', async error => {
  if (error.message.includes('Authentication')) {
    await auth.refreshWsToken();
  }
});
```

### Fallback Mechanisms

WebSocket の接続に失敗したとき:

1. 通知のベルは、画面を開いたときと、窓に focus が戻ったときに読み直す
2. 定期のポーリングと、画面での警告の表示は無い
3. 指数バックオフで再試行する
4. 最大 5 回再接続を試みて、あきらめる

## Consequences

### Positive

- 主の認証では httpOnly cookie の安全性を保てる
- リアルタイムの WebSocket の機能が使える
- WebSocket の token が短命で、露出する時間が短い
- token の自動更新で、体験が途切れない
- 関心の分離が明確（HTTP と WebSocket の認証）
- WebSocket がつながらなくても、通知は HTTP で読める

### Negative

- token の管理が少し複雑になる
- 二重の token の発行で、遅延が 2 ms 増える
- WebSocket の token を React の state に持つので、メモリを使う
- token の更新のタイミングを、注意して合わせる必要がある

### Neutral

- token の更新の失敗を監視する必要がある
- WebSocket の接続の成功率を追う必要がある
- token の寿命を、チームの理解のために文書にする必要がある

## Security Analysis

1. **XSS への防御**: 主の認証は httpOnly cookie で保たれる
2. **token の露出**: WebSocket の token はメモリだけにあり、localStorage には置かない
3. **時間の窓**: access token の期限と「今 + 1 時間」の早いほうの期限が、攻撃できる範囲を狭める
4. **token の区別**: `type: 'websocket'` が token の取り違えを防ぐ
5. **利用者の確認**: 接続のたびに、利用者が DB にいることを確かめる

## Monitoring & Alerting

次の指標を追います。

- WebSocket の接続の成功率（目標: > 99%）
- token の更新の成功率（目標: > 99.9%）
- session あたりの平均の再接続の回数

## Alternatives Considered

1. **session 方式の Socket.IO**: メモリの負荷のため却下
2. **httpOnly の属性を外す**: XSS に弱くなるため却下
3. **API 経由で WebSocket を中継する**: 複雑になるため却下
4. **長命の token 1 つ**: セキュリティ上の危険のため却下

## Migration Path

1. 認証の endpoint が WebSocket の token を返すようにする（済み）
2. Socket.IO のサーバーの middleware を変える（済み）
3. AuthContext に token の管理を足す（済み）
4. コンポーネントに切り替えの仕組みを足す（済み）
5. deploy する（済み。feature flag は無い。Rollback Strategy を参照）

## Rollback Strategy

問題が起きたとき:

1. 止めるための設定は無いので、変更を revert する
2. 通知のベルは、HTTP での読み取りを続ける（画面を開いたときと、窓に focus が戻ったとき）
3. すべての操作に HTTP の代替があるので、データは失われない

## References

- [Socket.IO Authentication Guide](https://socket.io/docs/v4/middlewares/#authentication)
- [JWT Best Practices (OWASP)](https://cheatsheetseries.owasp.org/cheatsheets/JSON_Web_Token_Cheat_Sheet_for_Java.html)
- [httpOnly Cookie Security](https://developer.mozilla.org/en-US/docs/Web/HTTP/Cookies#security)

## Approval

- **Reviewed by**: 02_SECURITY_QUALITY_GUARDIAN
- **Security Impact**: 緩和策を付けて許容できる
- **Performance Impact**: 小さい（+2 ms）
- **Implementation Status**: 2025-08-11 に完了
