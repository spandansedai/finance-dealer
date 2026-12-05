/**
 * @file lib/offline/session.ts
 * @description Who is signed in, without needing the internet.
 *
 * `supabase.auth.getUser()` asks the server every time, so offline it fails and
 * pages would treat the user as signed out (and show guest demo data). This
 * reads the session saved in the browser first, and only lets the server
 * overrule it when the server actually answers.
 */

import type { User } from '@supabase/supabase-js';
import { supabase } from '@/lib/supabase';
import { isNetworkError } from './network';

export async function getSignedInUser(): Promise<User | null> {
  const { data } = await supabase.auth.getSession();
  const local = data.session?.user ?? null;
  if (!local) return null;
  if (typeof navigator !== 'undefined' && navigator.onLine === false) return local;
  try {
    const { data: checked, error } = await supabase.auth.getUser();
    // The server could not be reached: keep the saved session.
    if (error && isNetworkError(error)) return local;
    return checked.user ?? null;
  } catch {
    return local;
  }
}
