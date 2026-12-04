import { apiClient } from '../../../services/api/client'

// Must match ANALYTICS_TYPES in backend/src/analytics/dto/analytics.dto.ts and the contract (docs/analytics-n8n-contract.md §8)
export const ANALYSIS_TYPES = [
    'ap_summary',
    'dpo_aging',
    'invoices_review',
    'custom_question',
    'payables_forecast',
    'overdue_high_value',
    'stale_payments'
] as const

export type AnalysisType = (typeof ANALYSIS_TYPES)[number]

export const ANALYSIS_LABELS: Record<AnalysisType, string> = {
    ap_summary: 'ملخص الحسابات الدائنة',
    dpo_aging: 'تحليل أعمار الديون و DPO',
    invoices_review: 'مراجعة الفواتير',
    custom_question: 'المساعد الذكي',
    payables_forecast: 'توقعات المدفوعات (4 أسابيع)',
    overdue_high_value: 'فواتير متأخرة عالية القيمة',
    stale_payments: 'حالات دفع تحتاج تحديث'
}

/** Types whose n8n workflow writes the report with an AI model (contract §8); the others are rule-based */
export const AI_ANALYSIS_TYPES: ReadonlySet<AnalysisType> = new Set<AnalysisType>([
    'ap_summary',
    'invoices_review',
    'custom_question',
    'payables_forecast'
])

/** Jobs and stored selections of removed types (e.g. top_suppliers) may still exist. */
export function isAnalysisType(value: unknown): value is AnalysisType {
    return typeof value === 'string' && (ANALYSIS_TYPES as readonly string[]).includes(value)
}

// Section 1 buttons
export const PRESET_TYPES = ANALYSIS_TYPES.filter((t) => t !== 'custom_question')

export interface AnalysisRequestBody {
    type: AnalysisType
    question?: string
}

export interface AnalysisKpi {
    label: string
    value: number | string
    unit?: string
}

export interface AnalysisChartItem {
    label: string
    value: number
}

export interface AnalysisChartData {
    kind: 'bar'
    items: AnalysisChartItem[]
}

export interface AnalysisResult {
    type: AnalysisType
    title: string
    generatedAt: string
    kpis?: AnalysisKpi[]
    chart?: AnalysisChartData
    report?: string
}

export type AnalysisJobStatus = 'pending' | 'completed' | 'failed'

export interface AnalysisJob {
    id: string
    type: AnalysisType
    question?: string
    status: AnalysisJobStatus
    result?: AnalysisResult
    error?: string
    createdAt: string
    completedAt?: string
}

export async function createAnalysisJob(body: AnalysisRequestBody): Promise<{ jobId: string }> {
    const { data } = await apiClient.post<{ jobId: string }>('/analytics', body)
    return data
}

export async function getAnalysisJob(jobId: string): Promise<AnalysisJob> {
    const { data } = await apiClient.get<AnalysisJob>(`/analytics/jobs/${jobId}`)
    return data
}

export async function getLatestAnalysis(): Promise<Partial<Record<AnalysisType, AnalysisResult>>> {
    const { data } = await apiClient.get<Record<string, AnalysisResult>>('/analytics/latest')
    // The backend already lists only current types; drop anything else so the page never shows it
    const latest: Partial<Record<AnalysisType, AnalysisResult>> = {}
    for (const [type, result] of Object.entries(data ?? {})) {
        if (isAnalysisType(type) && result) latest[type] = result
    }
    return latest
}
