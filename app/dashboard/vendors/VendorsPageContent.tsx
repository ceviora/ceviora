'use client';

import { useAuth } from '@/hooks/useAuth';
import { canAccess } from '../admin/Gate';
import VendorsContent, { type VendorsContentProps } from './VendorsContent';

/** Adds the global-role display rule (SUPER_ADMIN or not) to the vendors screen. Authorization stays in the APIs. */
export default function VendorsPageContent(props: VendorsContentProps) {
  const { user, loading } = useAuth();
  const isSuperAdmin = loading || !user ? null : canAccess(user.role, 'super');
  return <VendorsContent {...props} isSuperAdmin={isSuperAdmin} />;
}
