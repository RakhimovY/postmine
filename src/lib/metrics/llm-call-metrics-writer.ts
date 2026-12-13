type MetricRow = Record<string, unknown>;

let warnedMissingEnv = false;
let loggedWriterActive = false;

function hasMetricEnv(): boolean {
  return Boolean(process.env.SUPABASE_SERVICE_ROLE_KEY?.trim() && process.env.NEXT_PUBLIC_SUPABASE_URL?.trim());
}

export async function insertLlmCallMetricRow(metric: MetricRow, logPrefix: string): Promise<void> {
  if (!hasMetricEnv()) {
    if (!warnedMissingEnv) {
      warnedMissingEnv = true;
      console.warn('[metrics] llm_call_metrics disabled: missing SUPABASE_SERVICE_ROLE_KEY or NEXT_PUBLIC_SUPABASE_URL');
    }
    return;
  }

  try {
    const { createAdminSupabase } = await import('@/lib/services/supabase');
    const admin = createAdminSupabase();
    const { error } = await admin.from('llm_call_metrics').insert(metric);
    if (error) {
      console.error(`${logPrefix} llm_call_metrics insert failed`, error.message);
      return;
    }
    if (!loggedWriterActive) {
      loggedWriterActive = true;
       
      console.log('[metrics] llm_call_metrics writer active');
    }
  } catch (e) {
    console.error(`${logPrefix} llm_call_metrics insert error`, e instanceof Error ? e.message : String(e));
  }
}


