import { Alert, Empty, Flex, Spin, Typography } from 'antd'
import { AiOutlineBarChart } from 'react-icons/ai'
import PageHeader from '../../shared/components/PageHeader'
import MainButton from '../../shared/components/MainButton'
import AnalysisRequest from '../components/AnalysisRequest'
import AnalysisKpis from '../components/AnalysisKpis'
import AnalysisChart from '../components/AnalysisChart'
import AnalysisReport from '../components/AnalysisReport'
import { useAnalytics } from '../hooks/useAnalytics'
import { AI_ANALYSIS_TYPES, isAnalysisType } from '../api/analyticsApi'
import type { AnalysisChartItem } from '../api/analyticsApi'

// The backend doesn't check chart items: keep only those with a text label and a finite number
function validChartItems(items: unknown): AnalysisChartItem[] {
    if (!Array.isArray(items)) return []
    return items.filter(
        (item): item is AnalysisChartItem =>
            !!item &&
            typeof item === 'object' &&
            typeof (item as AnalysisChartItem).label === 'string' &&
            typeof (item as AnalysisChartItem).value === 'number' &&
            Number.isFinite((item as AnalysisChartItem).value)
    )
}

const { Title, Text } = Typography

export default function AnalyticsPage() {
    const { run, retry, canRetry, result, isPending, activeType, errorMessage, connectionProblem } = useAnalytics()

    const hasKpis = !!result?.kpis?.length
    // An empty or invalid items list shows no chart box at all
    const chartItems = validChartItems(result?.chart?.items)
    const hasChart = chartItems.length > 0
    const aiGenerated = !!result && isAnalysisType(result.type) && AI_ANALYSIS_TYPES.has(result.type)
    const hasReport = !!result?.report?.trim()

    const generatedAt = result?.generatedAt ? new Date(result.generatedAt) : null
    const generatedAtText =
        generatedAt && !Number.isNaN(generatedAt.getTime()) ? generatedAt.toLocaleString('ar-SA') : null

    const renderResult = () => {
        if (isPending) {
            return (
                <Flex vertical align="center" justify="center" gap={16} style={{ padding: 60 }}>
                    <Spin size="large" />
                    <Text>جاري التحليل… قد يستغرق ذلك من 20 إلى 60 ثانية</Text>
                    {connectionProblem && (
                        <Text type="warning">تعذر الاتصال بالخادم، نحاول مرة ثانية…</Text>
                    )}
                </Flex>
            )
        }

        if (errorMessage) {
            return (
                <Flex vertical align="center" gap={16} style={{ padding: '40px 16px' }}>
                    <Alert
                        message={errorMessage}
                        type="error"
                        showIcon
                        style={{ width: '100%', maxWidth: 500 }}
                    />
                    {canRetry && <MainButton text="حاول مرة ثانية" type="primary" onClick={retry} />}
                </Flex>
            )
        }

        if (result) {
            if (!hasKpis && !hasChart && !hasReport) {
                return (
                    <Flex vertical align="center" justify="center" style={{ padding: 60 }}>
                        <Empty description="لا توجد بيانات كافية لعرض هذا التحليل" />
                    </Flex>
                )
            }

            return (
                <Flex vertical gap={24}>
                    <Flex align="center" justify="space-between" wrap gap={8}>
                        <div>
                            <Title level={4} style={{ margin: 0 }}>
                                {result.title}
                            </Title>
                            {generatedAtText && (
                                <Text type="secondary" style={{ fontSize: 13 }}>
                                    تم التحليل بتاريخ: {generatedAtText}
                                </Text>
                            )}
                        </div>
                        {activeType && activeType !== 'custom_question' && (
                            <MainButton
                                text="تحديث التحليل"
                                size="small"
                                disabled={isPending}
                                onClick={() => run({ type: activeType }, { force: true })}
                            />
                        )}
                    </Flex>
                    {hasKpis && <AnalysisKpis kpis={result.kpis!} />}
                    {hasChart && <AnalysisChart chart={{ kind: 'bar', items: chartItems }} />}
                    {hasReport && <AnalysisReport report={result.report!} aiGenerated={aiGenerated} />}
                </Flex>
            )
        }

        return (
            <Flex vertical align="center" justify="center" style={{ padding: 60 }}>
                <Empty description="اختر تحليلاً من الأعلى أو اكتب سؤالك" />
            </Flex>
        )
    }

    return (
        <>
            <PageHeader pageIcon={<AiOutlineBarChart />} pagename1="التحليلات" page1path="/analytics" />

            <Flex vertical gap={24}>
                <AnalysisRequest onRun={run} disabled={isPending} activeType={activeType} />
                {renderResult()}
            </Flex>
        </>
    )
}
