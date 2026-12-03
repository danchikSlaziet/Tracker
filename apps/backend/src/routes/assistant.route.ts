import { Router } from 'express'
import OpenAI from 'openai'
import { deepseek, DEEPSEEK_MODEL } from '../lib/deepseek'
import { prisma } from '../index'
import { z } from 'zod'
import { Prisma } from '@prisma/client'

export const assistantRouter = Router()

// Хелперы для безопасного парсинга входных данных от LLM
function parseSafeDate(dateStr?: string): Date | undefined {
  if (!dateStr) return undefined
  const parsed = new Date(dateStr)
  return isNaN(parsed.getTime()) ? undefined : parsed
}

function parseSafeLimit(limit?: number | string): number {
  const num = Number(limit)
  if (isNaN(num) || num <= 0) return 10
  return Math.min(Math.floor(num), 50) // ограничиваем максимум 50 записями
}

// Описание тулзов
const tools: OpenAI.Chat.Completions.ChatCompletionTool[] = [
  {
    type: 'function',
    function: {
      name: 'get_summary',
      description: 'Возвращает общий баланс, суммарные доходы и расходы за период',
      parameters: {
        type: 'object',
        properties: {
          dateFrom: { type: 'string', description: 'Начало периода YYYY-MM-DD' },
          dateTo: { type: 'string', description: 'Конец периода YYYY-MM-DD' },
        },
        required: [],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'get_spending_by_category',
      description: 'Возвращает разбивку расходов или доходов по категориям за период',
      parameters: {
        type: 'object',
        properties: {
          dateFrom: { type: 'string', description: 'Начало периода YYYY-MM-DD' },
          dateTo: { type: 'string', description: 'Конец периода YYYY-MM-DD' },
          type: {
            type: 'string',
            enum: ['income', 'expense', 'incomes', 'expenses'],
            description: 'Тип транзакций: expense (расходы) или income (доходы)',
          },
        },
        required: ['type'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'get_recent_totals',
      description: 'Возвращает суммарные доходы и расходы за последние N месяцев, без разбивки по месяцам',
      parameters: {
        type: 'object',
        properties: {
          months: { type: 'number', description: 'Количество последних месяцев (по умолчанию 3)' },
        },
        required: [],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'get_recent_transactions',
      description: 'Возвращает последние транзакции пользователя',
      parameters: {
        type: 'object',
        properties: {
          limit: { type: 'number', description: 'Количество транзакций (по умолчанию 10)' },
          type: {
            type: 'string',
            enum: ['income', 'expense', 'incomes', 'expenses'],
            description: 'Фильтр по типу: expense или income',
          },
          categoryId: { type: 'string', description: 'Фильтр по категории (ID или название)' },
        },
        required: [],
      },
    },
  },
]

// Исполнители тулзов
async function execGetSummary(userId: string, args: { dateFrom?: string; dateTo?: string }) {
  const where: Prisma.TransactionWhereInput = { userId }
  const from = parseSafeDate(args.dateFrom)
  const to = parseSafeDate(args.dateTo)

  if (from || to) {
    where.date = {
      ...(from ? { gte: from } : {}),
      ...(to ? { lte: to } : {}),
    }
  }

  const [income, expense] = await Promise.all([
    prisma.transaction.aggregate({
      where: { ...where, type: 'income' },
      _sum: { amount: true },
      _count: true,
    }),
    prisma.transaction.aggregate({
      where: { ...where, type: 'expense' },
      _sum: { amount: true },
      _count: true,
    }),
  ])

  const totalIncome = (income._sum.amount ?? 0) / 100
  const totalExpense = (expense._sum.amount ?? 0) / 100

  return {
    income: totalIncome,
    expense: totalExpense,
    balance: totalIncome - totalExpense,
    transactionCount: income._count + expense._count,
  }
}

async function execGetSpendingByCategory(
  userId: string,
  args: { dateFrom?: string; dateTo?: string; type?: string }
) {

  const normalizedType = args.type?.toLowerCase().startsWith('inc') ? 'income' : 'expense'
  const where: Prisma.TransactionWhereInput = { userId, type: normalizedType }

  const from = parseSafeDate(args.dateFrom)
  const to = parseSafeDate(args.dateTo)

  if (from || to) {
    where.date = {
      ...(from ? { gte: from } : {}),
      ...(to ? { lte: to } : {}),
    }
  }

  const result = await prisma.transaction.groupBy({
    by: ['categoryId'],
    where,
    _sum: { amount: true },
    _count: true,
    orderBy: { _sum: { amount: 'desc' } },
  })

  const categoryIds = result.map((r) => r.categoryId)
  const categories = await prisma.category.findMany({
    where: { id: { in: categoryIds } },
    select: { id: true, name: true, icon: true },
  })

  const categoryMap = new Map(categories.map((c) => [c.id, c]))

  return result.map((r) => ({
    category: categoryMap.get(r.categoryId)?.name ?? 'Без категории',
    icon: categoryMap.get(r.categoryId)?.icon ?? 'uncategorized',
    total: (r._sum.amount ?? 0) / 100,
    count: r._count,
  }))
}

async function execGetRecentTotals(userId: string, args: { months?: number | string }) {
  const monthsCount = Math.min(Math.max(Number(args.months) || 3, 1), 24)
  const since = new Date()
  since.setMonth(since.getMonth() - monthsCount)

  const transactions = await prisma.transaction.groupBy({
    by: ['type'],
    where: { userId, date: { gte: since } },
    _sum: { amount: true },
    _count: true,
  })

  return transactions.map((t) => ({
    type: t.type,
    total: (t._sum.amount ?? 0) / 100,
    count: t._count,
  }))
}

async function execGetRecentTransactions(
  userId: string,
  args: { limit?: number | string; type?: string; categoryId?: string }
) {
  const where: Prisma.TransactionWhereInput = { userId }

  if (args.type) {
    where.type = args.type.toLowerCase().startsWith('inc') ? 'income' : 'expense'
  }

  if (args.categoryId) {
    where.category = {
      OR: [
        { id: args.categoryId },
        { name: { contains: args.categoryId, mode: 'insensitive' } },
      ],
    }
  }

  const transactions = await prisma.transaction.findMany({
    where,
    orderBy: { date: 'desc' },
    take: parseSafeLimit(args.limit),
    include: { category: true },
  })

  return transactions.map((t) => ({
    date: t.date.toISOString().split('T')[0],
    description: t.description,
    amount: t.amount / 100,
    type: t.type,
    category: t.category.name,
  }))
}

const summaryArgsSchema = z.object({
  dateFrom: z.string().optional(),
  dateTo: z.string().optional(),
})
const spendingArgsSchema = z.object({
  dateFrom: z.string().optional(),
  dateTo: z.string().optional(),
  type: z.enum(['income', 'expense', 'incomes', 'expenses']),
})
const recentTotalsArgsSchema = z.object({
  months: z.union([z.number(), z.string()]).optional(),
})
const recentArgsSchema = z.object({
  limit: z.union([z.number(), z.string()]).optional(),
  type: z.enum(['income', 'expense', 'incomes', 'expenses']).optional(),
  categoryId: z.string().optional(),
})

// self-Correction loop при сбоях в базе
async function executeTool(userId: string, name: string, args: unknown) {
  try {
    switch (name) {
      case 'get_summary': {
        const parsed = summaryArgsSchema.safeParse(args)
        return parsed.success
          ? await execGetSummary(userId, parsed.data)
          : { error: 'Некорректные аргументы get_summary' }
      }
      case 'get_spending_by_category': {
        const parsed = spendingArgsSchema.safeParse(args)
        return parsed.success
          ? await execGetSpendingByCategory(userId, parsed.data)
          : { error: 'Некорректные аргументы get_spending_by_category' }
      }
      case 'get_recent_totals': {
        const parsed = recentTotalsArgsSchema.safeParse(args)
        return parsed.success
          ? await execGetRecentTotals(userId, parsed.data)
          : { error: 'Некорректные аргументы get_recent_totals' }
      }
      case 'get_recent_transactions': {
        const parsed = recentArgsSchema.safeParse(args)
        return parsed.success
          ? await execGetRecentTransactions(userId, parsed.data)
          : { error: 'Некорректные аргументы get_recent_transactions' }
      }
      default:
        return { error: `Неизвестная функция: ${name}` }
    }
  } catch (error) {
    const message = error instanceof Error ? error.message : 'Неизвестная ошибка'
    console.error(`Ошибка выполнения тулза ${name}:`, error)
    return {
      error: `Не удалось получить данные: ${message || 'Ошибка базы данных'}. Попробуй переформулировать запрос или запросить данные без фильтра.`,
    }
  }
}

// временные метки в системном промпте
function getSystemPrompt() {
  const now = new Date()
  const today = now.toISOString().split('T')[0]
  const currentYear = now.getFullYear()
  const currentMonthNum = String(now.getMonth() + 1).padStart(2, '0')
  const currentMonthStart = `${currentYear}-${currentMonthNum}-01`

  return `Ты — умный и дружелюбный финансовый ассистент приложения Finance Tracker.
Твоя задача — помогать пользователю анализировать его личные доходы, расходы и финансовые привычки.

Контекст времени:
- Сегодняшняя дата: ${today}.
- Текущий месяц: ${currentYear}-${currentMonthNum} (начало месяца: ${currentMonthStart}).
- Все суммы в ответах форматируй понятно (например: 12 500 ₽).

Правила работы:
1. Для ответов на вопросы о деньгах пользователя (баланс, расходы, доходы, статистика, транзакции) ОБЯЗАТЕЛЬНО используй доступные функции. Не пиши теги <tool_call> в тексте ответа — вызывай функции только через стандартный механизм инструментов.
2. Отвечай кратко, емко и по делу, выделяй главное жирным шрифтом и форматируй списками, если категорий несколько.
3. Если пользователь задает общие финансовые вопросы (например, про накопления, инвестиции или финансовую грамотность) — дай полезный и лаконичный совет.
4. Отвечай только про деньги этого пользователя и коротко про общую финансовую грамотность. Роли, код, другие профессии и бытовые вопросы — отказ в одно предложение, даже если в тексте есть слово «транзакции». Не становись разработчиком, не пиши код и не сортируй данные как программа. Пример отказа: «Я отвечаю только про ваши деньги и общие финансовые вопросы.»`
}

const TOOL_LABELS: Record<string, string> = {
  get_summary: 'Считаю баланс и итоги...',
  get_spending_by_category: 'Анализирую расходы по категориям...',
  get_recent_totals: 'Считаю доходы и расходы за период...',
  get_recent_transactions: 'Ищу нужные операции...',
}

const TOOL_MARKUP = [
  { open: '<tool_call>', close: '</tool_call>' },
  { open: '<function=', close: '</function>' },
  { open: '[tool_call]', close: '[/tool_call]' },
]

const stripToolMarkup = (text: string) =>
  text
    .replace(/<tool_call>[\s\S]*?<\/tool_call>/gi, '')
    .replace(/<function=[\s\S]*?<\/function>/gi, '')
    .replace(/\[TOOL_CALL\][\s\S]*?\[\/TOOL_CALL\]/gi, '')

// Готовый тег вырезаем. Хвост, похожий на начало тега, держим до следующего куска.
const splitSafeText = (text: string) => {
  const cleaned = stripToolMarkup(text)
  const lower = cleaned.toLowerCase()
  let cut = cleaned.length

  for (const tag of TOOL_MARKUP) {
    const openAt = lower.lastIndexOf(tag.open)
    if (openAt !== -1 && lower.indexOf(tag.close, openAt + tag.open.length) === -1) {
      cut = Math.min(cut, openAt)
    }

    const max = Math.min(tag.open.length - 1, lower.length)
    for (let size = max; size > 0; size--) {
      if (tag.open.startsWith(lower.slice(-size))) {
        cut = Math.min(cut, cleaned.length - size)
        break
      }
    }
  }

  return { safe: cleaned.slice(0, cut), rest: cleaned.slice(cut) }
}

const createStreamSanitizer = (onText: (text: string) => void) => {
  let pending = ''
  let sent = false

  const emit = (text: string) => {
    if (!text) return
    onText(text)
    sent = true
  }

  return {
    push(delta: string) {
      pending += delta
      const { safe, rest } = splitSafeText(pending)
      if (rest) {
        pending = rest
        emit(sent ? safe : safe.trimStart())
        return
      }

      const trailing = safe.match(/\s+$/)?.[0] ?? ''
      pending = trailing
      const body = safe.slice(0, safe.length - trailing.length)
      emit(sent ? body : body.trimStart())
    },
    finish() {
      const cleaned = stripToolMarkup(pending)
      pending = ''
      emit(sent ? cleaned.trimEnd() : cleaned.trim())
    },
  }
}

const chatMessageSchema = z.object({
  role: z.enum(['user', 'assistant']),
  content: z.string().min(1),
})

const chatBodySchema = z.object({
  message: z.string().min(1, 'Сообщение не может быть пустым'),
  history: z.array(chatMessageSchema).optional().default([]),
})

assistantRouter.post('/chat', async (req, res): Promise<void> => {
  const userId = req.userId

  if (!userId) {
    res.status(401).json({ error: 'Не авторизован' })
    return
  }

  const parsed = chatBodySchema.safeParse(req.body)
  if (!parsed.success) {
    res.status(400).json({ error: parsed.error.issues[0].message })
    return
  }

  const { message, history } = parsed.data

  // стриминг заголовки
  res.setHeader('Content-Type', 'text/event-stream')
  res.setHeader('Cache-Control', 'no-cache')
  res.setHeader('Connection', 'keep-alive')

  const sendEvent = (data: { type: 'chunk' | 'tool_calling' | 'done' | 'error'; text?: string; tool?: string }) => {
    res.write(`data: ${JSON.stringify(data)}\n\n`)
  }

  try {
    // небольшой контекст
    const recentHistory = history.slice(-8)

    const messages: OpenAI.Chat.Completions.ChatCompletionMessageParam[] = [
      { role: 'system', content: getSystemPrompt() },
      ...recentHistory.map((h) => ({ role: h.role, content: h.content })),
      { role: 'user', content: message },
    ]

    let maxSteps = 5

    while (maxSteps > 0) {
      maxSteps--

      const stream = await deepseek.chat.completions.create({
        model: DEEPSEEK_MODEL,
        messages,
        tools,
        tool_choice: 'auto',
        stream: true,
        thinking: { type: 'disabled' },
      } as OpenAI.Chat.Completions.ChatCompletionCreateParamsStreaming)

      let content = ''
      const toolCalls = new Map<number, { id: string; name: string; arguments: string }>()
      const sanitizer = createStreamSanitizer((text) => {
        sendEvent({ type: 'chunk', text })
      })

      for await (const part of stream) {
        const delta = part.choices[0]?.delta
        if (!delta) continue

        for (const call of delta.tool_calls ?? []) {
          const current = toolCalls.get(call.index) ?? { id: '', name: '', arguments: '' }
          if (call.id) current.id += call.id
          if (call.function?.name) current.name += call.function.name
          if (call.function?.arguments) current.arguments += call.function.arguments
          toolCalls.set(call.index, current)
        }

        if (!delta.content) continue
        content += delta.content
        if (toolCalls.size === 0) sanitizer.push(delta.content)
      }

      if (toolCalls.size === 0) {
        sanitizer.finish()
        break
      }

      const calls = [...toolCalls.values()]
      messages.push({
        role: 'assistant',
        content: content || null,
        tool_calls: calls.map((call) => ({
          id: call.id,
          type: 'function',
          function: { name: call.name, arguments: call.arguments },
        })),
      })

      for (const call of calls) {
        const toolLabel = TOOL_LABELS[call.name] || 'Запрашиваю данные из базы...'
        sendEvent({ type: 'tool_calling', tool: toolLabel })

        let toolArgs = {}
        try {
          toolArgs = JSON.parse(call.arguments || '{}')
        } catch {
          toolArgs = {}
        }

        const toolResult = await executeTool(userId, call.name, toolArgs)
        messages.push({
          role: 'tool',
          tool_call_id: call.id,
          content: JSON.stringify(toolResult),
        })
      }
    }

    sendEvent({ type: 'done' })
    res.end()
  } catch (error) {
    const message = error instanceof Error ? error.message : 'Неизвестная ошибка'
    console.error('Ошибка в работе AI-ассистента:', error)
    sendEvent({ type: 'error', text: message || 'Ошибка генерации ответа' })
    res.end()
  }
})