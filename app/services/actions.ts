'use server'

import { randomBytes } from 'node:crypto'
import { revalidatePath } from 'next/cache'
import { requireUser } from '@/web/supabase-server'
import { createServerStore } from '@/store/server'
import {
  validateServiceRegistration,
  validateServiceDescription,
  validateOwnerDiscordIds,
  validateHeartbeatRegistration,
  validateHeartbeatRegistrations,
} from '@/core/registration'
import { isUuid } from '@/web/queries'

export type RegistrationState =
  | { status: 'idle' }
  | { status: 'error'; errors: string[] }
  // secret 只在這一刻存在於畫面上：DB 存的是明文，但頁面刻意不再回讀，
  // 忘了就走 rotate 換一把，避免金鑰長期停留在任何人的瀏覽器分頁裡。
  | { status: 'created'; serviceName: string; heartbeatNames: string[]; secret: string }
  | { status: 'rotated'; serviceName: string; secret: string }
  | { status: 'description-updated'; serviceName: string }
  | { status: 'owner-updated'; serviceName: string }
  | { status: 'heartbeat-added'; serviceName: string; heartbeatName: string }

function newSecret(): string {
  return randomBytes(32).toString('hex')
}

function field(form: FormData, name: string): string {
  const value = form.get(name)
  return typeof value === 'string' ? value.trim() : ''
}

function fields(form: FormData, name: string): string[] {
  return form.getAll(name).map((value) => (typeof value === 'string' ? value.trim() : ''))
}

/**
 * 建立服務，並可選擇同時登記一或多個心跳（表單每列心跳送同名欄位，依序對齊）。
 * 兩者合併成一次操作是刻意的——分兩步最常見的失誤就是建完服務忘了登記心跳，
 * CI 接上去只會一直收 404。
 */
export async function registerServiceAction(
  _prev: RegistrationState,
  form: FormData,
): Promise<RegistrationState> {
  await requireUser()

  const serviceInput = validateServiceRegistration({
    name: field(form, 'serviceName'),
    description: field(form, 'description'),
    ownerDiscordIds: field(form, 'ownerDiscordIds'),
  })
  const wantsHeartbeat = field(form, 'withHeartbeat') === 'on'
  const intervals = fields(form, 'intervalSeconds')
  const graces = fields(form, 'graceSeconds')
  const heartbeatInput = wantsHeartbeat
    ? validateHeartbeatRegistrations(
        fields(form, 'heartbeatName').map((name, index) => ({
          name,
          intervalSeconds: intervals[index],
          graceSeconds: graces[index],
        })),
      )
    : null

  // 先處理服務名稱失敗，順道把心跳的錯誤一起帶上——使用者一次看完所有問題，
  // 不必修一個送一次。分兩個判斷（而非合併成一包）是為了讓型別窄化自然成立，
  // 底下才不需要一個永遠不會執行到的分支。
  if (!serviceInput.ok) {
    return {
      status: 'error',
      errors: [
        ...serviceInput.errors,
        ...(heartbeatInput === null || heartbeatInput.ok ? [] : heartbeatInput.errors),
      ],
    }
  }
  if (heartbeatInput !== null && !heartbeatInput.ok) {
    return { status: 'error', errors: heartbeatInput.errors }
  }

  const store = createServerStore()
  const secret = newSecret()
  const service = await store.createService(serviceInput.value.name,
    secret,
    serviceInput.value.description,
    serviceInput.value.ownerDiscordIds,
  )
  if (service === null) {
    return { status: 'error', errors: [`服務名稱「${serviceInput.value.name}」已經存在`] }
  }

  const heartbeatNames: string[] = []
  if (heartbeatInput !== null && heartbeatInput.ok) {
    // 逐個寫入：數量有上限（HEARTBEATS_MAX），且同批重複名稱已在驗證時擋掉，
    // 新服務底下不會有既有心跳，這裡的 null 實務上不會發生，僅作防禦。
    for (const input of heartbeatInput.value) {
      const heartbeat = await store.createHeartbeat(service.id, input)
      // 服務已經建起來了，心跳這步失敗不該把整筆吞掉——回報部分成功，讓使用者補登記。
      if (heartbeat === null) {
        revalidatePath('/services')
        revalidatePath('/')
        return {
          status: 'error',
          errors: [`服務已建立，但心跳名稱「${input.name}」重複，請在下方單獨登記`],
        }
      }
      heartbeatNames.push(heartbeat.name)
    }
  }

  revalidatePath('/services')
  revalidatePath('/')
  return { status: 'created', serviceName: service.name, heartbeatNames, secret }
}

/** 對既有服務補登記心跳 */
export async function registerHeartbeatAction(
  _prev: RegistrationState,
  form: FormData,
): Promise<RegistrationState> {
  await requireUser()

  const serviceId = field(form, 'serviceId')
  const serviceName = field(form, 'serviceName')
  if (!isUuid(serviceId)) return { status: 'error', errors: ['服務不存在'] }

  const input = validateHeartbeatRegistration({
    name: field(form, 'heartbeatName'),
    intervalSeconds: field(form, 'intervalSeconds'),
    graceSeconds: field(form, 'graceSeconds'),
  })
  if (!input.ok) return { status: 'error', errors: input.errors }

  const heartbeat = await createServerStore().createHeartbeat(serviceId, input.value)
  if (heartbeat === null) {
    return { status: 'error', errors: [`心跳名稱「${input.value.name}」在這個服務下已經存在`] }
  }

  revalidatePath('/services')
  revalidatePath('/')
  return { status: 'heartbeat-added', serviceName, heartbeatName: heartbeat.name }
}

/** 重新產生金鑰。舊金鑰即刻失效——CI 未同步更新前，該服務的回報全數 401。 */
export async function rotateSecretAction(
  _prev: RegistrationState,
  form: FormData,
): Promise<RegistrationState> {
  await requireUser()

  const serviceId = field(form, 'serviceId')
  const serviceName = field(form, 'serviceName')
  if (!isUuid(serviceId)) return { status: 'error', errors: ['服務不存在'] }

  const secret = newSecret()
  const ok = await createServerStore().rotateWebhookSecret(serviceId, secret)
  if (!ok) return { status: 'error', errors: ['服務不存在'] }

  revalidatePath('/services')
  return { status: 'rotated', serviceName, secret }
}

/** 更新服務說明。說明是 AI 判級的背景資料，改動只影響之後新判的 issue。 */
export async function updateServiceDescriptionAction(
  _prev: RegistrationState,
  form: FormData,
): Promise<RegistrationState> {
  await requireUser()

  const serviceId = field(form, 'serviceId')
  const serviceName = field(form, 'serviceName')
  if (!isUuid(serviceId)) return { status: 'error', errors: ['服務不存在'] }

  const input = validateServiceDescription(field(form, 'description'))
  if (!input.ok) return { status: 'error', errors: input.errors }

  const ok = await createServerStore().updateServiceDescription(serviceId, input.value)
  if (!ok) return { status: 'error', errors: ['服務不存在'] }

  revalidatePath('/services')
  return { status: 'description-updated', serviceName }
}

/** 更新（或清空）服務負責人。通知會 tag 這些 Discord 使用者；空值 = 不 tag。 */
export async function updateServiceOwnerAction(
  _prev: RegistrationState,
  form: FormData,
): Promise<RegistrationState> {
  await requireUser()

  const serviceId = field(form, 'serviceId')
  const serviceName = field(form, 'serviceName')
  if (!isUuid(serviceId)) return { status: 'error', errors: ['服務不存在'] }

  const input = validateOwnerDiscordIds(field(form, 'ownerDiscordIds'))
  if (!input.ok) return { status: 'error', errors: input.errors }

  const ok = await createServerStore().updateServiceOwners(serviceId, input.value)
  if (!ok) return { status: 'error', errors: ['服務不存在'] }

  revalidatePath('/services')
  return { status: 'owner-updated', serviceName }
}
