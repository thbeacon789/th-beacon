import { requireUser } from '@/web/supabase-server'
import { createServerStore } from '@/store/server'
import { formatDateTime } from '@/web/format'
import {
  RegisterServiceForm,
  AddHeartbeatForm,
  RotateSecretForm,
  EditDescriptionForm,
  EditOwnerForm,
} from './registration-ui'

export const dynamic = 'force-dynamic'

export default async function ServicesPage() {
  // 與 requireUser 並行（理由同 app/page.tsx）
  const [, services] = await Promise.all([
    requireUser(),
    createServerStore().listRegisteredServices(),
  ])

  return (
    <main className="reg-page">
      <div className="page-head">
        <h1>服務登記</h1>
        <p className="hint">
          登記服務、取得 HMAC 金鑰、登記心跳名稱。完成後把金鑰交給該專案的 CI 即可接入。
        </p>
      </div>

      <section className="card">
        <h2>登記新服務</h2>
        <RegisterServiceForm />
      </section>

      <section className="card reg-list">
        <div className="card-head">
          <h2>已登記的服務</h2>
          <span className="hint">{services.length} 個</span>
        </div>

        {services.length === 0 && (
          <p className="empty">
            <strong>還沒有任何服務</strong>
            <span>用上面的表單登記第一個。</span>
          </p>
        )}

        <div className="reg-service-list">
          {services.map((service) => (
            <details key={service.id} className="reg-service">
              <summary className="reg-service-head">
                <h3 className="mono">{service.name}</h3>
                {!service.hasWebhookSecret && (
                  <span className="badge badge-P1">未設定金鑰</span>
                )}
                <span className="hint">{service.heartbeats.length} 個心跳</span>
              </summary>

              <div className="reg-service-body">
                <section className="reg-section">
                  <h4 className="reg-section-title">服務說明</h4>
                  <EditDescriptionForm
                    serviceId={service.id}
                    serviceName={service.name}
                    description={service.description}
                  />
                </section>

                <section className="reg-section">
                  <h4 className="reg-section-title">負責人（Discord）</h4>
                  <EditOwnerForm
                    serviceId={service.id}
                    serviceName={service.name}
                    ownerDiscordIds={service.ownerDiscordIds}
                  />
                </section>

                <section className="reg-section">
                  <h4 className="reg-section-title">
                    心跳<span className="hint">{service.heartbeats.length} 個</span>
                  </h4>
                  {service.heartbeats.length === 0 ? (
                    <p className="reg-warn">
                      尚未登記任何心跳——CI 現在送過來會收到 404。請在下方登記。
                    </p>
                  ) : (
                    <div className="table-wrap">
                      <table>
                        <thead>
                          <tr>
                            <th scope="col">心跳名稱</th>
                            <th scope="col" className="num">
                              間隔
                            </th>
                            <th scope="col" className="num">
                              寬限
                            </th>
                            <th scope="col">最後回報</th>
                            <th scope="col">狀態</th>
                          </tr>
                        </thead>
                        <tbody>
                          {service.heartbeats.map((hb) => (
                            <tr key={hb.id}>
                              <td className="mono">{hb.name}</td>
                              <td className="num">{hb.intervalSeconds}s</td>
                              <td className="num">{hb.graceSeconds}s</td>
                              <td className="cell-time">
                                {hb.lastRunAt === null ? (
                                  <span className="muted">尚未回報</span>
                                ) : (
                                  formatDateTime(hb.lastRunAt)
                                )}
                              </td>
                              <td>
                                {hb.lastRunStatus === null ? (
                                  <span className="muted">—</span>
                                ) : (
                                  <span
                                    className={
                                      hb.lastRunStatus === 'pass' ? 'status-healthy' : 'status-down'
                                    }
                                  >
                                    {hb.lastRunStatus}
                                  </span>
                                )}
                                {!hb.enabled && <span className="muted"> · 已停用</span>}
                              </td>
                            </tr>
                          ))}
                        </tbody>
                      </table>
                    </div>
                  )}

                  <div className="reg-add">
                    <AddHeartbeatForm serviceId={service.id} serviceName={service.name} />
                  </div>
                </section>

                <section className="reg-section">
                  <h4 className="reg-section-title">HMAC 金鑰</h4>
                  <RotateSecretForm serviceId={service.id} serviceName={service.name} />
                </section>
              </div>
            </details>
          ))}
        </div>
      </section>
    </main>
  )
}
