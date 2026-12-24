'use client'

import { useActionState, useRef, useState } from 'react'
import { SubmitButton } from '@/web/submit-button'
import {
  INTERVAL_MIN,
  INTERVAL_MAX,
  GRACE_MIN,
  GRACE_MAX,
  NAME_PATTERN_SOURCE,
  DESCRIPTION_MAX,
  HEARTBEATS_MAX,
} from '@/core/registration'
import {
  registerServiceAction,
  registerHeartbeatAction,
  rotateSecretAction,
  updateServiceDescriptionAction,
  updateServiceOwnerAction,
  type RegistrationState,
} from './actions'

const IDLE: RegistrationState = { status: 'idle' }

// 每日一次是最常見的 CI 排程；寬限 2 小時吸收排隊與重跑。
const DEFAULT_INTERVAL = 86400
const DEFAULT_GRACE = 7200

const OWNER_HINT =
  'Discord 開發者模式下對使用者按右鍵 → 複製使用者 ID；可填多人（最多 10 人），以逗號、空白或換行分隔'

const NAME_TITLE = '小寫英數與連字號，須以英數開頭結尾'

/**
 * 心跳的三個欄位。建立服務與補登記兩處共用——欄位定義只有一份，
 * min/max 也直接引用 core 的門檻常數，不讓前端驗證與後端規則分岔。
 */
function HeartbeatFields({ required, showHints }: { required: boolean; showHints: boolean }) {
  return (
    <>
      <label>
        心跳名稱
        <input
          name="heartbeatName"
          required={required}
          placeholder="daily-test"
          pattern={NAME_PATTERN_SOURCE}
          title={NAME_TITLE}
        />
      </label>
      <label>
        回報間隔（秒）
        <input
          type="number"
          name="intervalSeconds"
          defaultValue={DEFAULT_INTERVAL}
          min={INTERVAL_MIN}
          max={INTERVAL_MAX}
          required={required}
        />
        {showHints && <span className="hint">CI 實際排程頻率。每天一次 = 86400</span>}
      </label>
      <label>
        寬限期（秒）
        <input
          type="number"
          name="graceSeconds"
          defaultValue={DEFAULT_GRACE}
          min={GRACE_MIN}
          max={GRACE_MAX}
          required={required}
        />
        {showHints && <span className="hint">CI 排隊／重跑的緩衝。超過 間隔＋寬限 才算逾期</span>}
      </label>
    </>
  )
}

function ErrorList({ state }: { state: RegistrationState }) {
  if (state.status !== 'error') return null
  return (
    <ul className="reg-errors" role="alert">
      {state.errors.map((error) => (
        <li key={error}>{error}</li>
      ))}
    </ul>
  )
}

/**
 * 金鑰只在 action 回傳的那一次渲染裡存在。刻意不寫進 localStorage、不放進 URL，
 * 重新整理就消失——使用者若沒存下來，正確做法是 rotate 換一把新的。
 */
function SecretPanel({ secret, title, hint }: { secret: string; title: string; hint: string }) {
  const [copied, setCopied] = useState(false)
  const [copyFailed, setCopyFailed] = useState(false)

  const copy = async () => {
    try {
      await navigator.clipboard.writeText(secret)
      setCopied(true)
      setCopyFailed(false)
    } catch {
      // 非 https（或使用者拒絕權限）時 clipboard API 不可用——不靜默失敗，
      // 明講一聲讓使用者自己選取複製，否則他會以為已經複製到了。
      setCopyFailed(true)
    }
  }

  return (
    <div className="secret-panel" role="status">
      <strong className="secret-title">{title}</strong>
      <p className="secret-warn">⚠ 這把金鑰只顯示這一次，離開或重新整理就看不到了。</p>
      <div className="secret-value">
        <code className="mono">{secret}</code>
        <button type="button" onClick={copy}>
          {copied ? '已複製' : '複製'}
        </button>
      </div>
      {copyFailed && (
        <p className="hint">無法自動複製（瀏覽器不允許），請手動選取上方文字。</p>
      )}
      <p className="hint">{hint}</p>
    </div>
  )
}

export function RegisterServiceForm() {
  const [state, action] = useActionState(registerServiceAction, IDLE)
  const [withHeartbeat, setWithHeartbeat] = useState(true)
  // 每列心跳只需要一個穩定的 key：欄位本身是 uncontrolled，移除中間一列時
  // 其餘列的輸入值靠 key 留在原本的 DOM 節點上，不能用 index 當 key。
  const nextRowId = useRef(1)
  const [rowIds, setRowIds] = useState([0])
  const addRow = () => setRowIds((ids) => [...ids, nextRowId.current++])
  const removeRow = (id: number) => setRowIds((ids) => ids.filter((rowId) => rowId !== id))

  return (
    <div className="reg-block">
      <form action={action} className="reg-form">
        <label>
          服務名稱
          <input
            name="serviceName"
            required
            placeholder="my-service"
            pattern={NAME_PATTERN_SOURCE}
            title={NAME_TITLE}
          />
          <span className="hint">小寫英數與連字號。這個值就是 CI 要送的 X-Beacon-Service。</span>
        </label>

        <label>
          服務說明
          <textarea
            name="description"
            required
            maxLength={DESCRIPTION_MAX}
            rows={3}
            placeholder="這個服務做什麼、誰在用、哪些錯誤特別重要"
          />
          <span className="hint">AI 判 issue 等級時會參考；最多 {DESCRIPTION_MAX} 字。</span>
        </label>

        <label>
          負責人 Discord ID（選填，可多人）
          <textarea
            name="ownerDiscordIds"
            rows={2}
            placeholder="123456789012345678, 234567890123456789"
          />
          <span className="hint">{OWNER_HINT}。設定後，這個服務的告警會 tag 這些人。</span>
        </label>

        <label className="reg-check">
          <input
            type="checkbox"
            name="withHeartbeat"
            checked={withHeartbeat}
            onChange={(event) => setWithHeartbeat(event.target.checked)}
          />
          同時登記心跳（建議：沒登記心跳的話 CI 回報會收 404）
        </label>

        {withHeartbeat && (
          <div className="reg-nested">
            {rowIds.map((id, index) => (
              <div
                key={id}
                className="reg-heartbeat-row"
                role="group"
                aria-label={`心跳 ${index + 1}`}
              >
                <div className="reg-heartbeat-head">
                  <span>心跳 {index + 1}</span>
                  {rowIds.length > 1 && (
                    <button
                      type="button"
                      className="reg-row-remove"
                      onClick={() => removeRow(id)}
                      aria-label={`移除心跳 ${index + 1}`}
                    >
                      移除
                    </button>
                  )}
                </div>
                <HeartbeatFields required showHints={index === 0} />
              </div>
            ))}
            {rowIds.length < HEARTBEATS_MAX && (
              <button
                type="button"
                className="reg-row-add"
                onClick={addRow}
                aria-label="新增心跳"
                title="新增心跳"
              >
                +
              </button>
            )}
          </div>
        )}

        <ErrorList state={state} />
        <SubmitButton pendingLabel="登記中…">登記服務</SubmitButton>
      </form>

      {state.status === 'created' && (
        <SecretPanel
          secret={state.secret}
          title={`「${state.serviceName}」已登記${state.heartbeatNames.length === 0 ? '' : `，心跳${state.heartbeatNames.map((name) => `「${name}」`).join('、')}已就緒`}`}
          hint={
            state.heartbeatNames.length === 0
              ? '請把金鑰存進該專案 CI 的 secrets（BEACON_SECRET）。接心跳前記得先在下方登記心跳名稱。'
              : '請把金鑰存進該專案 CI 的 secrets（BEACON_SECRET），接著照 API 文件（/docs）設定 CI。'
          }
        />
      )}
    </div>
  )
}

export function AddHeartbeatForm({
  serviceId,
  serviceName,
}: {
  serviceId: string
  serviceName: string
}) {
  const [state, action] = useActionState(registerHeartbeatAction, IDLE)

  return (
    <form action={action} className="reg-form reg-form-inline">
      <input type="hidden" name="serviceId" value={serviceId} />
      <input type="hidden" name="serviceName" value={serviceName} />
      <HeartbeatFields required showHints={false} />
      <SubmitButton pendingLabel="新增中…">新增心跳</SubmitButton>
      <ErrorList state={state} />
      {state.status === 'heartbeat-added' && (
        <p className="reg-ok" role="status">
          心跳「{state.heartbeatName}」已登記，CI 現在可以開始回報了。
        </p>
      )}
    </form>
  )
}

export function RotateSecretForm({
  serviceId,
  serviceName,
}: {
  serviceId: string
  serviceName: string
}) {
  const [state, action] = useActionState(rotateSecretAction, IDLE)
  const [armed, setArmed] = useState(false)

  return (
    <div className="reg-rotate">
      {!armed ? (
        <button type="button" className="btn-danger" onClick={() => setArmed(true)}>
          重新產生金鑰
        </button>
      ) : (
        <form action={action} className="reg-form-inline">
          <input type="hidden" name="serviceId" value={serviceId} />
          <input type="hidden" name="serviceName" value={serviceName} />
          <span className="reg-warn">
            舊金鑰會立刻失效，「{serviceName}」的 CI 在更新 secret 前會全部收到 401。
          </span>
          <SubmitButton pendingLabel="產生中…">確定重新產生</SubmitButton>
          <button type="button" onClick={() => setArmed(false)}>
            取消
          </button>
        </form>
      )}
      <ErrorList state={state} />
      {state.status === 'rotated' && (
        <SecretPanel
          secret={state.secret}
          title={`「${state.serviceName}」的新金鑰`}
          hint="立刻更新該專案 CI 的 BEACON_SECRET，否則下一次回報就會失敗。"
        />
      )}
    </div>
  )
}

export function EditDescriptionForm({
  serviceId,
  serviceName,
  description,
}: {
  serviceId: string
  serviceName: string
  description: string | null
}) {
  const [editing, setEditing] = useState(false)
  // 儲存成功就收回編輯狀態；失敗則留在輸入框，讓使用者直接修正
  const [state, action] = useActionState(
    async (prev: RegistrationState, form: FormData) => {
      const next = await updateServiceDescriptionAction(prev, form)
      if (next.status === 'description-updated') setEditing(false)
      return next
    },
    IDLE,
  )

  return (
    <div className="reg-description">
      {!editing ? (
        <>
          {description === null ? (
            <p className="reg-warn">尚未填寫：AI 判級會缺少服務背景</p>
          ) : (
            <p>{description}</p>
          )}
          <button type="button" onClick={() => setEditing(true)}>
            {description === null ? '填寫說明' : '編輯說明'}
          </button>
        </>
      ) : (
        <form action={action} className="reg-form">
          <input type="hidden" name="serviceId" value={serviceId} />
          <input type="hidden" name="serviceName" value={serviceName} />
          <textarea
            name="description"
            required
            maxLength={DESCRIPTION_MAX}
            rows={4}
            defaultValue={description ?? ''}
            aria-label={`「${serviceName}」的服務說明`}
          />
          <div className="reg-actions">
            <SubmitButton pendingLabel="儲存中…">儲存說明</SubmitButton>
            <button type="button" onClick={() => setEditing(false)}>
              取消
            </button>
          </div>
        </form>
      )}
      <ErrorList state={state} />
      {state.status === 'description-updated' && (
        <p className="reg-ok" role="status">
          「{state.serviceName}」的說明已更新。
        </p>
      )}
    </div>
  )
}

export function EditOwnerForm({
  serviceId,
  serviceName,
  ownerDiscordIds,
}: {
  serviceId: string
  serviceName: string
  ownerDiscordIds: string[]
}) {
  const [editing, setEditing] = useState(false)
  const [state, action] = useActionState(
    async (prev: RegistrationState, form: FormData) => {
      const next = await updateServiceOwnerAction(prev, form)
      if (next.status === 'owner-updated') setEditing(false)
      return next
    },
    IDLE,
  )

  return (
    <div className="reg-description">
      {!editing ? (
        <>
          {ownerDiscordIds.length === 0 ? (
            <p className="reg-warn">尚未設定：告警不會 tag 任何人</p>
          ) : (
            ownerDiscordIds.map((id) => (
              <p key={id} className="mono">
                {id}
              </p>
            ))
          )}
          <button type="button" onClick={() => setEditing(true)}>
            {ownerDiscordIds.length === 0 ? '設定負責人' : '修改負責人'}
          </button>
        </>
      ) : (
        <form action={action} className="reg-form">
          <input type="hidden" name="serviceId" value={serviceId} />
          <input type="hidden" name="serviceName" value={serviceName} />
          <textarea
            name="ownerDiscordIds"
            rows={3}
            placeholder="123456789012345678, 234567890123456789"
            defaultValue={ownerDiscordIds.join('\n')}
            aria-label={`「${serviceName}」的負責人 Discord ID（可多人）`}
          />
          <span className="hint">{OWNER_HINT}。留空儲存＝清除負責人。</span>
          <div className="reg-actions">
            <SubmitButton pendingLabel="儲存中…">儲存負責人</SubmitButton>
            <button type="button" onClick={() => setEditing(false)}>
              取消
            </button>
          </div>
        </form>
      )}
      <ErrorList state={state} />
      {state.status === 'owner-updated' && (
        <p className="reg-ok" role="status">
          「{state.serviceName}」的負責人已更新。
        </p>
      )}
    </div>
  )
}
