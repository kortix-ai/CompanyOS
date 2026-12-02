import { keepPreviousData, useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { backendApi } from '../core/http/api-client';

/**
 * One instance admin. An admin reaches the admin console and, where the server
 * restricts it, is the only one who creates workspaces. Two sources: the
 * server config (`KORTIX_PLATFORM_ADMIN_EMAILS`, never an SSO user) and a
 * grant by user id (any user, SSO included).
 */
export interface AdminInstanceAdmin {
  /** Null: a config email nobody has signed up with yet. */
  user_id: string | null;
  email: string | null;
  /** Signs in through a SAML IdP. */
  sso: boolean;
  /** The account whose IdP signs this user in. */
  sso_account_name: string | null;
  role: 'admin' | 'super_admin';
  /** Set in the server config: only the config removes it. */
  from_config: boolean;
  /** Granted in the console: an admin can remove it. */
  granted: boolean;
  granted_at: string | null;
  granted_by_email: string | null;
}

export interface AdminInstanceAdmins {
  /** The caller may add and remove admins. */
  can_manage: boolean;
  /** Who creates workspaces on this server. */
  workspace_creation: 'everyone' | 'instance_admins';
  admins: AdminInstanceAdmin[];
}

/** A user the "Add admin" picker offers. */
export interface AdminInstanceUser {
  user_id: string;
  email: string | null;
  sso: boolean;
  sso_account_name: string | null;
  is_admin: boolean;
}

export const ADMIN_INSTANCE_ADMINS_PATH = '/admin/api/instance-admins';

export function adminInstanceAdminPath(userId: string): string {
  return `${ADMIN_INSTANCE_ADMINS_PATH}/${userId}`;
}

export function adminInstanceAdminCandidatesPath(query: string): string {
  return `${ADMIN_INSTANCE_ADMINS_PATH}/candidates?q=${encodeURIComponent(query)}`;
}

const INSTANCE_ADMINS_KEY = ['admin', 'instance-admins'] as const;

/** Every instance admin, by email (platform admins only). */
export function useAdminInstanceAdmins() {
  return useQuery<AdminInstanceAdmins>({
    queryKey: INSTANCE_ADMINS_KEY,
    queryFn: async () => {
      const response = await backendApi.get<AdminInstanceAdmins>(ADMIN_INSTANCE_ADMINS_PATH);
      if (response.error) throw response.error;
      return response.data!;
    },
  });
}

/** Up to 20 users whose email contains `query`. Runs from 2 characters. */
export function useAdminInstanceAdminCandidates(query: string) {
  const q = query.trim();
  return useQuery<AdminInstanceUser[]>({
    queryKey: [...INSTANCE_ADMINS_KEY, 'candidates', q],
    queryFn: async () => {
      const response = await backendApi.get<{ users: AdminInstanceUser[] }>(adminInstanceAdminCandidatesPath(q));
      if (response.error) throw response.error;
      return response.data!.users;
    },
    enabled: q.length >= 2,
    placeholderData: keepPreviousData,
  });
}

/** Make a user an instance admin, by user id. */
export function useAdminGrantInstanceAdmin() {
  const queryClient = useQueryClient();
  return useMutation<void, Error, { userId: string }>({
    mutationFn: async ({ userId }) => {
      const response = await backendApi.put(adminInstanceAdminPath(userId), undefined, { showErrors: false });
      if (response.error) throw response.error;
    },
    onSuccess: () => queryClient.invalidateQueries({ queryKey: INSTANCE_ADMINS_KEY }),
  });
}

/**
 * Remove a user's granted admin role. Refusals reject with an `ApiError` whose
 * code is `instance_admin_self`, `instance_admin_from_config`,
 * `instance_admin_super_admin` or `instance_admin_manage_denied`.
 */
export function useAdminRevokeInstanceAdmin() {
  const queryClient = useQueryClient();
  return useMutation<void, Error, { userId: string }>({
    mutationFn: async ({ userId }) => {
      const response = await backendApi.delete(adminInstanceAdminPath(userId), { showErrors: false });
      if (response.error) throw response.error;
    },
    onSuccess: () => queryClient.invalidateQueries({ queryKey: INSTANCE_ADMINS_KEY }),
  });
}
