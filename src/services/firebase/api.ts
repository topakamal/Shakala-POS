import {
  createUserWithEmailAndPassword,
  deleteUser,
  EmailAuthProvider,
  getIdToken,
  reauthenticateWithCredential,
  signInWithEmailAndPassword,
  sendEmailVerification,
  signOut,
  updatePassword,
  type User,
} from 'firebase/auth'
import {
  collection,
  doc,
  getDoc,
  getDocs,
  orderBy,
  query,
  runTransaction,
  setDoc,
  updateDoc,
  writeBatch,
  type DocumentReference,
  where,
} from 'firebase/firestore'
import { firebaseAuth, firebaseDb } from './config'
import type {
  AccountStore,
  AccountUser,
  AuthPayload,
} from '@/services/api/client'
import type { ChangeEnvelope, PullResult, PushResult } from '@/services/sync/types'

const profileRef = (uid: string) => doc(firebaseDb, 'users', uid)
const storeRef = (id: string) => doc(firebaseDb, 'stores', id)
const entityRef = (storeId: string, entity: string, id: string) =>
  doc(firebaseDb, 'stores', storeId, entity, id)

const SYNC_ENTITIES = [
  'categories', 'products', 'media', 'cashier_sessions', 'sales', 'sale_items',
  'cashflow_categories', 'cashflow_entries',
] as const

const EMAIL_VERIFICATION_SETTINGS = {
  url: 'https://shakala-pos.firebaseapp.com',
  handleCodeInApp: false,
} as const

/**
 * Profil cloud hanya menyimpan nama + outlet aktif. Daftar outlet TIDAK
 * dipercaya dari profil — sumber kebenaran adalah query
 * `stores where owner_id == uid`, ditegakkan juga di firestore.rules.
 * (Field `stores`/`account_role` pada profil lama adalah warisan fitur staf
 * yang sudah dihapus; dibersihkan otomatis saat login.)
 */
interface ProfileData {
  name: string
  email: string
  current_store_id: string | null
}

function requireUser(): User {
  const user = firebaseAuth.currentUser
  if (!user) throw new Error('Sesi Firebase belum aktif. Silakan masuk kembali.')
  return user
}

async function tokenOf(user: User): Promise<string> {
  return getIdToken(user, true)
}

function userShape(user: User, currentStoreId: string | null, profileName?: string): AccountUser {
  return {
    id: user.uid,
    name: profileName?.trim() || user.displayName || user.email?.split('@')[0] || 'Owner',
    email: user.email || '',
    avatar_url: user.photoURL,
    current_store_id: currentStoreId,
  }
}

/** Outlet yang benar-benar dimiliki user, menurut dokumen toko di server. */
async function ownedStores(uid: string): Promise<AccountStore[]> {
  const result = await getDocs(query(collection(firebaseDb, 'stores'), where('owner_id', '==', uid)))
  return result.docs
    .map((row) => ({
      store: {
        id: row.id,
        name: String(row.data().name ?? 'Outlet'),
        logo_ref: (row.data().logo_ref as string | null | undefined) ?? null,
      } satisfies AccountStore,
      createdAt: Number(row.data().created_at ?? 0),
    }))
    .sort((a, b) => a.createdAt - b.createdAt)
    .map((row) => row.store)
}

async function payloadFor(user: User): Promise<AuthPayload> {
  const profile = await getDoc(profileRef(user.uid))
  const data = profile.data() as Partial<ProfileData> & Record<string, unknown> | undefined
  const stores = await ownedStores(user.uid)
  const requested = data?.current_store_id
    ? stores.find((store) => String(store.id) === String(data.current_store_id))
    : undefined
  const currentStoreId = requested ? String(requested.id) : stores[0] ? String(stores[0].id) : null

  // Self-heal profil: buat bila belum ada, bersihkan field warisan fitur
  // staf, dan luruskan outlet aktif bila sudah tidak dimiliki.
  const hasLegacyFields = !!data && ('stores' in data || 'account_role' in data)
  if (!profile.exists() || hasLegacyFields || (data?.current_store_id ?? null) !== currentStoreId) {
    await setDoc(profileRef(user.uid), {
      name: data?.name?.trim() || user.displayName || user.email?.split('@')[0] || 'Owner',
      email: user.email || '',
      current_store_id: currentStoreId,
    })
  }

  return { token: await tokenOf(user), user: userShape(user, currentStoreId, data?.name), stores }
}

export class FirebaseApiClient {
  async loginEmail(email: string, password: string): Promise<AuthPayload> {
    const credential = await signInWithEmailAndPassword(firebaseAuth, email, password)
    if (!credential.user.emailVerified) {
      await sendEmailVerification(credential.user, EMAIL_VERIFICATION_SETTINGS)
      await signOut(firebaseAuth)
      throw new Error('Email belum terverifikasi. Tautan verifikasi baru telah dikirim, termasuk kemungkinan masuk folder spam.')
    }
    return payloadFor(credential.user)
  }

  /** Pendaftaran khusus owner: akun + outlet pertama dibuat sekaligus. */
  async registerEmail(name: string, email: string, password: string, outletName = ''): Promise<AuthPayload> {
    const credential = await createUserWithEmailAndPassword(firebaseAuth, email, password)
    const storeId = crypto.randomUUID()
    await setDoc(storeRef(storeId), {
      name: outletName.trim() || 'Outlet baru',
      owner_id: credential.user.uid,
      created_at: Date.now(),
    })
    await setDoc(profileRef(credential.user.uid), {
      name: name.trim() || 'Owner',
      email,
      current_store_id: storeId,
    })
    await sendEmailVerification(credential.user, EMAIL_VERIFICATION_SETTINGS)
    await signOut(firebaseAuth)
    throw new Error('Pendaftaran berhasil. Silakan klik tautan verifikasi di email sebelum masuk.')
  }

  async me(): Promise<{ user: AccountUser; stores: AccountStore[] }> {
    return payloadFor(requireUser()).then(({ user, stores }) => ({ user, stores }))
  }

  async logout(): Promise<void> {
    await signOut(firebaseAuth)
  }

  async stores(): Promise<{ stores: AccountStore[] }> {
    return { stores: await ownedStores(requireUser().uid) }
  }

  async createStore(name: string): Promise<{ store: AccountStore; stores: AccountStore[] }> {
    const user = requireUser()
    const store: AccountStore = { id: crypto.randomUUID(), name: name.trim(), logo_ref: null }
    await setDoc(storeRef(String(store.id)), { name: store.name, owner_id: user.uid, created_at: Date.now() })
    await updateDoc(profileRef(user.uid), { current_store_id: String(store.id) })
    return { store, stores: await ownedStores(user.uid) }
  }

  async updateStoreBranding(id: string | number, name: string, logoRef: string | null): Promise<{ store: AccountStore }> {
    await this.requireOwner(String(id))
    const store: AccountStore = { id: String(id), name: name.trim(), logo_ref: logoRef }
    await updateDoc(storeRef(String(id)), { name: store.name, logo_ref: logoRef })
    return { store }
  }

  async renameStore(id: string | number, name: string): Promise<{ store: AccountStore }> {
    await this.requireOwner(String(id))
    await updateDoc(storeRef(String(id)), { name: name.trim() })
    const fresh = await getDoc(storeRef(String(id)))
    return {
      store: {
        id: String(id),
        name: String(fresh.data()?.name ?? name.trim()),
        logo_ref: (fresh.data()?.logo_ref as string | null | undefined) ?? null,
      },
    }
  }

  private async requireOwner(storeId: string): Promise<User> {
    const user = requireUser()
    const store = await getDoc(storeRef(storeId))
    if (!store.exists() || store.data()?.owner_id !== user.uid) throw new Error('Outlet ini bukan milik akun Anda.')
    return user
  }

  private async deleteStoreChildren(storeId: string, includeStore: boolean): Promise<void> {
    const refs: DocumentReference[] = []
    for (const entity of SYNC_ENTITIES) {
      const rows = await getDocs(collection(firebaseDb, 'stores', storeId, entity))
      refs.push(...rows.docs.map((row) => row.ref))
    }
    // Sisa dokumen staf versi lama ikut dibersihkan (rules hanya mengizinkan
    // owner me-list & menghapusnya).
    const members = await getDocs(collection(firebaseDb, 'stores', storeId, 'members'))
    refs.push(...members.docs.map((row) => row.ref))
    if (includeStore) refs.push(storeRef(storeId))
    for (let i = 0; i < refs.length; i += 450) {
      const batch = writeBatch(firebaseDb)
      for (const reference of refs.slice(i, i + 450)) batch.delete(reference)
      await batch.commit()
    }
  }

  async changePassword(currentPassword: string, nextPassword: string): Promise<void> {
    const user = requireUser()
    if (!user.email) throw new Error('Akun ini tidak menggunakan login email dan password.')
    await reauthenticateWithCredential(user, EmailAuthProvider.credential(user.email, currentPassword))
    await updatePassword(user, nextPassword)
  }

  async deleteStore(id: string | number): Promise<{ stores: AccountStore[]; currentStoreId: string | null }> {
    const user = await this.requireOwner(String(id))
    await this.deleteStoreChildren(String(id), true)
    const stores = await ownedStores(user.uid)
    const currentStoreId = stores[0] ? String(stores[0].id) : null
    await updateDoc(profileRef(user.uid), { current_store_id: currentStoreId })
    return { stores, currentStoreId }
  }

  /** Hapus permanen semua outlet milik akun ini. Wajib verifikasi password. */
  async resetStore(storeId: string, password: string): Promise<void> {
    const user = await this.requireOwner(storeId)
    if (!user.email) throw new Error('Akun ini tidak menggunakan login email dan password.')
    await reauthenticateWithCredential(user, EmailAuthProvider.credential(user.email, password))
    const owned = await ownedStores(user.uid)
    for (const store of owned) await this.deleteStoreChildren(String(store.id), true)
    await updateDoc(profileRef(user.uid), { current_store_id: null })
  }

  async deleteAccount(password: string): Promise<void> {
    const user = requireUser()
    if (!user.email) throw new Error('Akun ini tidak menggunakan login email dan password.')
    await reauthenticateWithCredential(user, EmailAuthProvider.credential(user.email, password))
    // Profil dan seluruh aktivitas sengaja dipertahankan sebagai jejak audit.
    await setDoc(profileRef(user.uid), {
      account_deleted: true,
      deleted_at: Date.now(),
      name: 'Akun dihapus',
      email: user.email,
    }, { merge: true })
    await deleteUser(user)
  }

  async syncPush(changes: ChangeEnvelope[], storeId: string): Promise<PushResult> {
    const acked: string[] = []
    const rejected: { id: string; reason: string }[] = []
    for (const change of changes) {
      try {
        const result = await runTransaction(firebaseDb, async (transaction) => {
          const reference = entityRef(storeId, change.entity, change.entityId)
          const current = await transaction.get(reference)
          const incoming = Number((change.payload as Record<string, unknown>).updated_at ?? change.createdAt)
          const stored = Number(current.data()?.updated_at ?? 0)
          if (current.exists() && incoming <= stored) return 'stale'
          const payload: Record<string, unknown> = {
            ...(change.payload as Record<string, unknown>),
            sync_version: Number(current.data()?.sync_version ?? 0) + 1,
          }
          if (change.op === 'delete') payload.deleted_at = payload.deleted_at ?? change.createdAt
          transaction.set(reference, payload, { merge: true })
          return 'acked'
        })
        if (result === 'acked') {
          acked.push(change.id)
        } else {
          // Cloud already contains a newer version. Treat this as resolved:
          // pull() will make the local copy converge to the cloud version.
          // Keeping it as a failed outbox row makes a successful sync look
          // broken forever and causes the same stale write to be retried.
          acked.push(change.id)
        }
      } catch (error) {
        rejected.push({ id: change.id, reason: error instanceof Error ? error.message : 'write_failed' })
      }
    }
    return { acked, rejected }
  }

  async syncPull(entity: string, since: number, storeId: string): Promise<PullResult> {
    const source = collection(firebaseDb, 'stores', storeId, entity)
    const result = await getDocs(query(source, where('updated_at', '>', since), orderBy('updated_at', 'asc')))
    const changes: Record<string, unknown>[] = result.docs.map((item) => ({ id: item.id, ...item.data() }))
    const cursor = changes.reduce((max, row) => Math.max(max, Number(row.updated_at ?? since)), since)
    return { entity, changes, cursor }
  }
}
