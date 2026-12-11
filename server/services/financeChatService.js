/**
 * SmartSpend AI Finance Chat Orchestrator
 * Kiến trúc 2 giai đoạn:
 *   1. Tool Planning: Gemini Flash (Parallel Race) hoặc Local NLU Fallback chọn 1-2 Read-only Tools với tham số chính xác.
 *   2. Tool Execution: Chạy truy vấn & tính toán thật 100% trên Turso DB (không bao giờ để LLM cộng nhẩm).
 *   3. Natural Answer Synthesis: Trả lời tiếng Việt ngắn gọn kèm Metric Pills và danh sách giao dịch dẫn chứng.
 */
import { getVietnamTimeParts } from '../utils/time.js';
import { loadFinanceSnapshot, executeFinanceTool } from './financeChatTools.js';

const CHAT_GEMINI_MODELS = [
  'gemini-3-flash-preview',
  'gemini-3.5-flash',
  'gemini-2.5-flash'
];

function fmtVND(num) {
  return new Intl.NumberFormat('vi-VN').format(Math.round(Math.abs(Number(num || 0)))) + ' ₫';
}

function normalizeText(str = '') {
  return String(str)
    .toLowerCase()
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/đ/g, 'd')
    .trim();
}

function extractText(data) {
  const parts = data?.candidates?.[0]?.content?.parts;
  if (!Array.isArray(parts) || parts.length === 0) return null;
  const nonThought = parts.find((p) => !p.thought && typeof p.text === 'string' && p.text.trim());
  const raw = nonThought ? nonThought.text : parts[parts.length - 1]?.text;
  if (!raw || typeof raw !== 'string') return null;
  return raw.replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/i, '').trim();
}

async function callGeminiParallel({ apiKey, prompt, jsonMode = false, timeoutMs = 8000, temperature = 0.2 }) {
  if (!apiKey) return null;

  const callOne = async (model) => {
    const endpoint = `https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent?key=${apiKey}`;
    const generationConfig = { temperature };
    if (jsonMode) generationConfig.responseMimeType = 'application/json';

    const res = await fetch(endpoint, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      signal: AbortSignal.timeout(timeoutMs),
      body: JSON.stringify({
        contents: [{ parts: [{ text: prompt }] }],
        generationConfig
      })
    });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const data = await res.json();
    const txt = extractText(data);
    if (!txt) throw new Error('Empty text');
    return txt;
  };

  try {
    return await Promise.any(CHAT_GEMINI_MODELS.map((m) => callOne(m)));
  } catch {
    return null;
  }
}

function getDateHelpers(todayIso) {
  const [y, m, d] = todayIso.split('-').map(Number);
  const toIso = (dt) =>
    `${dt.getFullYear()}-${String(dt.getMonth() + 1).padStart(2, '0')}-${String(dt.getDate()).padStart(2, '0')}`;

  const today = new Date(y, m - 1, d);
  const yesterday = new Date(y, m - 1, d - 1);

  // Tuần này (Thứ 2 -> Chủ Nhật)
  const dow = (today.getDay() + 6) % 7;
  const thisWeekStart = new Date(y, m - 1, d - dow);
  const thisWeekEnd = new Date(y, m - 1, d - dow + 6);
  const lastWeekStart = new Date(y, m - 1, d - dow - 7);
  const lastWeekEnd = new Date(y, m - 1, d - dow - 1);

  // Tháng này & Tháng trước
  const thisMonthStart = new Date(y, m - 1, 1);
  const thisMonthEnd = new Date(y, m, 0);
  const lastMonthStart = new Date(y, m - 2, 1);
  const lastMonthEnd = new Date(y, m - 1, 0);

  return {
    today: todayIso,
    yesterday: toIso(yesterday),
    thisWeekStart: toIso(thisWeekStart),
    thisWeekEnd: toIso(thisWeekEnd),
    lastWeekStart: toIso(lastWeekStart),
    lastWeekEnd: toIso(lastWeekEnd),
    thisMonthStart: toIso(thisMonthStart),
    thisMonthEnd: toIso(thisMonthEnd),
    lastMonthStart: toIso(lastMonthStart),
    lastMonthEnd: toIso(lastMonthEnd),
    curYear: y,
    curMonth: m
  };
}

/**
 * Local NLU Fallback: phân tích câu hỏi tiếng Việt thành tool plan khi không có Gemini hoặc API quá tải
 */
function buildLocalToolPlan(message, categories, accounts, dh) {
  const norm = normalizeText(message);

  // Nhận diện tài khoản / ví nếu người dùng nhắc cụ thể (VD: Viettel Money, Techcombank, Agribank, Tiền mặt)
  let detectedAccountId = null;
  if (Array.isArray(accounts)) {
    for (const acc of accounts) {
      const accNorm = normalizeText(acc.name || '');
      const codeNorm = normalizeText(acc.bank_code || '');
      if ((accNorm && norm.includes(accNorm)) || (codeNorm && codeNorm.length >= 3 && norm.includes(codeNorm))) {
        detectedAccountId = acc.id;
        break;
      }
    }
    if (!detectedAccountId) {
      if (norm.includes('viettel')) detectedAccountId = accounts.find((a) => normalizeText(a.name).includes('viettel'))?.id || null;
      else if (norm.includes('techcom') || /\btcb\b/.test(norm)) detectedAccountId = accounts.find((a) => normalizeText(a.name).includes('techcom'))?.id || null;
      else if (norm.includes('agri')) detectedAccountId = accounts.find((a) => normalizeText(a.name).includes('agri'))?.id || null;
      else if (norm.includes('tien mat')) detectedAccountId = accounts.find((a) => a.id === 'acc_cash' || normalizeText(a.name).includes('tien mat'))?.id || null;
    }
  }

  // 1. Xác định khoảng thời gian
  let startDate = dh.thisMonthStart;
  let endDate = dh.thisMonthEnd;
  let periodLabel = `tháng ${dh.curMonth}/${dh.curYear}`;

  const explicitMonth = norm.match(/thang\s*(\d{1,2})(?:\s*(?:\/|nam)\s*(\d{4}))?/);
  if (norm.includes('hom nay') || norm.includes('ngay nay')) {
    startDate = dh.today;
    endDate = dh.today;
    periodLabel = 'hôm nay';
  } else if (norm.includes('hom qua')) {
    startDate = dh.yesterday;
    endDate = dh.yesterday;
    periodLabel = 'hôm qua';
  } else if (norm.includes('tuan truoc')) {
    startDate = dh.lastWeekStart;
    endDate = dh.lastWeekEnd;
    periodLabel = 'tuần trước';
  } else if (norm.includes('tuan nay')) {
    startDate = dh.thisWeekStart;
    endDate = dh.thisWeekEnd;
    periodLabel = 'tuần này';
  } else if (norm.includes('thang truoc')) {
    startDate = dh.lastMonthStart;
    endDate = dh.lastMonthEnd;
    periodLabel = 'tháng trước';
  } else if (explicitMonth) {
    const mm = Math.min(12, Math.max(1, Number(explicitMonth[1])));
    const yy = explicitMonth[2] ? Number(explicitMonth[2]) : dh.curYear;
    const lastD = new Date(yy, mm, 0).getDate();
    startDate = `${yy}-${String(mm).padStart(2, '0')}-01`;
    endDate = `${yy}-${String(mm).padStart(2, '0')}-${String(lastD).padStart(2, '0')}`;
    periodLabel = `tháng ${mm}/${yy}`;
  } else if (norm.includes('tat ca') || norm.includes('tu truoc den nay') || norm.includes('tong cong')) {
    startDate = null;
    endDate = null;
    periodLabel = 'toàn thời gian';
  }

  // 2. So sánh 2 kỳ
  if (norm.includes('so sanh') || (norm.includes('thang nay') && norm.includes('thang truoc')) || (norm.includes('tuan nay') && norm.includes('tuan truoc'))) {
    if (norm.includes('tuan')) {
      return [{
        tool: 'compare_periods',
        args: {
          periodALabel: 'Tuần này',
          periodAStart: dh.thisWeekStart,
          periodAEnd: dh.thisWeekEnd,
          periodBLabel: 'Tuần trước',
          periodBStart: dh.lastWeekStart,
          periodBEnd: dh.lastWeekEnd
        }
      }];
    }
    return [{
      tool: 'compare_periods',
      args: {
        periodALabel: 'Tháng này',
        periodAStart: dh.thisMonthStart,
        periodAEnd: dh.thisMonthEnd,
        periodBLabel: 'Tháng trước',
        periodBStart: dh.lastMonthStart,
        periodBEnd: dh.lastMonthEnd
      }
    }];
  }

  // 3. Quỹ tiết kiệm / Số dư ví
  if (
    norm.includes('quy tiet kiem') ||
    norm.includes('tiet kiem duoc') ||
    norm.includes('so du') ||
    norm.includes('con bao nhieu tien') ||
    norm.includes('cac vi')
  ) {
    return [{ tool: 'get_accounts_and_savings', args: {} }];
  }

  // 4. Cho vay / Trả hộ / Thu hồi nợ / Trả nợ
  if (
    /\bno\b/.test(norm) ||
    /\bvay\b/.test(norm) ||
    /\bmuon\b/.test(norm) ||
    norm.includes('tra ho') ||
    norm.includes('thu hoi')
  ) {
    // Nếu không nhắc rõ khoảng thời gian cụ thể thì tra cứu toàn thời gian để không bỏ sót khoản nợ cũ
    const hasExplicitTime =
      norm.includes('hom nay') ||
      norm.includes('hom qua') ||
      norm.includes('tuan') ||
      norm.includes('thang');
    // Thử bắt tên người ngay trước "nợ" / "vay" / "mượn" (VD: "Đăng nợ tiền tôi...")
    const personMatch = message.trim().match(/^([A-ZÀ-Ỹ][a-zà-ỹ]+(?:\s+[A-ZÀ-Ỹ][a-zà-ỹ]+)?)\s+(?:nợ|vay|mượn)/i);
    const stopNames = new Set(['toi', 'minh', 'ai', 'ban', 'ho', 'nguoi', 'thang', 'tuan']);
    const candidateName = personMatch?.[1]?.trim() || '';
    const keyword = candidateName && !stopNames.has(normalizeText(candidateName)) ? candidateName : '';

    return [{
      tool: 'get_debt_and_loan_summary',
      args: {
        startDate: hasExplicitTime ? startDate : null,
        endDate: hasExplicitTime ? endDate : null,
        keyword
      }
    }];
  }

  // 5. Nhận diện từ khóa chi tiết (mục con cụ thể như "ăn sáng", "ăn trưa", "ăn tối", "trà sữa", "tiền nhà"...)
  //    vs nhóm danh mục rộng ("cà phê và đi chơi", "ăn uống", "mua sắm"...)
  const specificKeywords = [
    { match: 'an sang', kw: 'ăn sáng' },
    { match: 'an trua', kw: 'ăn trưa' },
    { match: 'an toi', kw: 'ăn tối' },
    { match: 'an khuya', kw: 'ăn khuya' },
    { match: 'tra sua', kw: 'trà sữa' },
    { match: 'banh trang', kw: 'bánh tráng' },
    { match: 'mi tom', kw: 'mì' },
    { match: 'che chieu', kw: 'chè' },
    { match: 'tien nha', kw: 'tiền nhà' },
    { match: 'tien dien', kw: 'điện' },
    { match: 'tien nuoc', kw: 'nước' },
    { match: 'musicbox', kw: 'musicbox' },
    { match: 'photoboot', kw: 'photoboot' },
    { match: 'grab', kw: 'grab' },
    { match: 'shopee', kw: 'shopee' },
    { match: 'lazada', kw: 'lazada' },
    { match: 'gui xe', kw: 'gửi xe' },
    { match: 'do xang', kw: 'xăng' }
  ];

  const foundSpecificKws = specificKeywords
    .filter((item) => norm.includes(item.match))
    .map((item) => item.kw);

  const categoryIds = new Set();
  const keywords = [...foundSpecificKws];

  // Chỉ map sang danh mục cha rộng nếu KHÔNG phải câu hỏi mục con cụ thể
  if (keywords.length === 0) {
    const catHints = [
      { patterns: ['ca phe', 'cafe', 'coffee', 'do uong'], catMatch: ['ca phe', 'do uong', 'coffee'] },
      { patterns: ['di choi', 'giai tri', 'phim', 'karaoke', 'game'], catMatch: ['giai tri', 'phim'] },
      { patterns: ['an uong', 'com', 'do an', 'tien an'], catMatch: ['com', 'do an', 'an uong'] },
      { patterns: ['di chuyen', 'xang', 'taxi', 'xe'], catMatch: ['di chuyen', 'xang', 'xe'] },
      { patterns: ['mua sam', 'quan ao', 'do dung'], catMatch: ['mua sam'] },
      { patterns: ['nha cua', 'hoa don', 'wifi'], catMatch: ['nha', 'hoa don', 'dien'] },
      { patterns: ['suc khoe', 'thuoc', 'kham', 'benh vien'], catMatch: ['suc khoe', 'y te'] },
      { patterns: ['hoc tap', 'sach', 'khoa hoc'], catMatch: ['hoc tap', 'sach'] }
    ];

    for (const hint of catHints) {
      if (hint.patterns.some((p) => norm.includes(p))) {
        for (const c of categories) {
          const cn = normalizeText(c.name);
          if (hint.catMatch.some((m) => cn.includes(m))) {
            categoryIds.add(c.id);
          }
        }
      }
    }
  }

  const isIncomeQuery = norm.includes('thu nhap') || norm.includes('luong') || norm.includes('kiem duoc') || norm.includes('tong thu');
  return [{
    tool: 'get_spending_summary',
    args: {
      startDate,
      endDate,
      categoryIds: [...categoryIds],
      keywords,
      accountId: detectedAccountId,
      type: isIncomeQuery ? 'INCOME' : 'EXPENSE',
      periodLabel
    }
  }];
}

/**
 * Xây dựng mảng Metric Pills tóm tắt cho giao diện
 */
function buildMetricsFromResults(toolResults) {
  const metrics = [];

  for (const r of toolResults) {
    if (r.tool === 'get_spending_summary') {
      metrics.push({
        label: r.type === 'INCOME' ? 'Tổng thu' : 'Tổng chi',
        value: fmtVND(r.totalAmount),
        tone: r.type === 'INCOME' ? 'income' : 'expense'
      });
      metrics.push({
        label: 'Số giao dịch',
        value: `${r.txCount} GD`,
        tone: 'neutral'
      });
      if (r.byCategory?.length >= 2 && r.byCategory[0]) {
        metrics.push({
          label: `Top: ${r.byCategory[0].name}`,
          value: fmtVND(r.byCategory[0].amount),
          tone: 'neutral'
        });
      }
    } else if (r.tool === 'compare_periods') {
      metrics.push({
        label: r.periodA.label,
        value: fmtVND(r.periodA.totalExpense),
        tone: 'expense'
      });
      metrics.push({
        label: r.periodB.label,
        value: fmtVND(r.periodB.totalExpense),
        tone: 'neutral'
      });
      const sign = r.diffExpense >= 0 ? '+' : '-';
      const pct = r.diffExpensePct !== null ? ` (${r.diffExpensePct >= 0 ? '+' : ''}${r.diffExpensePct}%)` : '';
      metrics.push({
        label: 'Chênh lệch',
        value: `${sign}${fmtVND(r.diffExpense)}${pct}`,
        tone: r.diffExpense > 0 ? 'expense' : 'income'
      });
    } else if (r.tool === 'get_accounts_and_savings') {
      metrics.push({
        label: 'Tổng số dư ví',
        value: fmtVND(r.totalBalance),
        tone: 'income'
      });
      metrics.push({
        label: 'Quỹ tiết kiệm hiện có',
        value: fmtVND(r.savingsFund.totalSaved),
        tone: r.savingsFund.totalSaved >= 0 ? 'income' : 'expense'
      });
    } else if (r.tool === 'get_debt_and_loan_summary') {
      metrics.push({
        label: 'Trả hộ / Cho vay',
        value: fmtVND(r.totalLoanOut),
        tone: 'expense'
      });
      metrics.push({
        label: 'Đã thu hồi',
        value: fmtVND(r.totalDebtCollected),
        tone: 'income'
      });
      if (r.totalDebtRepaid > 0) {
        metrics.push({
          label: 'Đã trả nợ',
          value: fmtVND(r.totalDebtRepaid),
          tone: 'neutral'
        });
      }
    } else if (r.tool === 'search_transactions') {
      metrics.push({
        label: 'Tìm thấy',
        value: `${r.totalMatched} GD`,
        tone: 'neutral'
      });
      metrics.push({
        label: 'Tổng giá trị',
        value: fmtVND(r.totalAmount),
        tone: 'expense'
      });
    }
  }

  return metrics.slice(0, 4);
}

function formatRangeVN(startDate, endDate) {
  if (!startDate && !endDate) return 'toàn thời gian';
  const fmt = (iso) => {
    const p = String(iso || '').split('-');
    return p.length === 3 ? `${p[2]}/${p[1]}/${p[0]}` : iso;
  };
  if (startDate === endDate) return `ngày ${fmt(startDate)}`;
  // Nếu là trọn tháng (01 -> ngày cuối tháng cùng năm/tháng)
  if (startDate?.endsWith('-01') && endDate && startDate.slice(0, 7) === endDate.slice(0, 7)) {
    const [y, m] = startDate.split('-');
    const lastDay = String(new Date(Number(y), Number(m), 0).getDate()).padStart(2, '0');
    if (endDate.endsWith(`-${lastDay}`)) {
      return `tháng ${Number(m)}/${y}`;
    }
  }
  return `từ ${fmt(startDate)} đến ${fmt(endDate)}`;
}

/**
 * Formatter câu trả lời tiếng Việt nội bộ (dùng làm fallback khi Gemini bận)
 */
function buildFallbackReply(toolResults) {
  const lines = [];
  for (const r of toolResults) {
    if (r.tool === 'get_spending_summary') {
      const rangeStr = formatRangeVN(r.startDate, r.endDate);
      const verb = r.type === 'INCOME' ? 'thu nhập' : 'chi tiêu';
      const accStr = r.accountName ? ` qua **${r.accountName}**` : '';
      if (r.txCount === 0) {
        lines.push(`Không có giao dịch ${verb} nào${accStr} khớp yêu cầu trong ${rangeStr}.`);
      } else {
        lines.push(`Trong **${rangeStr}**, tổng ${verb}${accStr} là **${fmtVND(r.totalAmount)}** qua **${r.txCount} giao dịch**.`);
        if (r.byCategory.length >= 2) {
          const topStr = r.byCategory
            .slice(0, 4)
            .map((c) => `• **${c.name}**: ${fmtVND(c.amount)} (${c.count} GD, ${c.sharePct}%)`)
            .join('\n');
          lines.push(topStr);
        }
      }
    } else if (r.tool === 'compare_periods') {
      const dir = r.diffExpense >= 0 ? 'tăng' : 'giảm';
      const pct = r.diffExpensePct !== null ? ` (${r.diffExpensePct >= 0 ? '+' : ''}${r.diffExpensePct}%)` : '';
      lines.push(
        `**${r.periodA.label}** bạn chi **${fmtVND(r.periodA.totalExpense)}**, so với **${r.periodB.label}** (**${fmtVND(r.periodB.totalExpense)}**) là **${dir} ${fmtVND(r.diffExpense)}${pct}**.`
      );
      if (r.categoryDiffs.length > 0) {
        lines.push(
          r.categoryDiffs
            .slice(0, 3)
            .map((d) => `• **${d.name}**: ${d.diff >= 0 ? '+' : '-'}${fmtVND(d.diff)} (${fmtVND(d.periodA)} vs ${fmtVND(d.periodB)})`)
            .join('\n')
        );
      }
    } else if (r.tool === 'get_accounts_and_savings') {
      lines.push(`Tổng số dư khả dụng hiện tại là **${fmtVND(r.totalBalance)}**.`);
      lines.push(r.accounts.map((a) => `• **${a.name}**: ${fmtVND(a.balance)}`).join('\n'));
      lines.push(
        `Quỹ tiết kiệm hiện có: **${fmtVND(r.savingsFund.totalSaved)}** (tháng này trích ròng ${r.savingsFund.thisMonthNet >= 0 ? '+' : '-'}${fmtVND(r.savingsFund.thisMonthNet)}).`
      );
    } else if (r.tool === 'get_debt_and_loan_summary') {
      if (r.txCount === 0) {
        lines.push(`Không tìm thấy giao dịch vay/nợ nào${r.keyword ? ` liên quan đến **${r.keyword}**` : ''}.`);
      } else {
        const who = r.keyword ? `Liên quan đến **${r.keyword}**: ` : '';
        const durStr = r.oldestLoanDate && typeof r.daysSinceOldestLoan === 'number'
          ? ` (từ ngày **${formatRangeVN(r.oldestLoanDate, r.oldestLoanDate).replace(/^ngày /, '')}** — đến nay đã được **${r.daysSinceOldestLoan} ngày**)`
          : '';
        lines.push(
          `${who}Tổng cho vay / trả hộ: **${fmtVND(r.totalLoanOut)}**${durStr} · Đã thu hồi: **${fmtVND(r.totalDebtCollected)}** · Còn chờ thu: **${fmtVND(Math.max(0, r.netPendingReceivable))}**.`
        );
        if (r.totalDebtRepaid > 0) {
          lines.push(`Ngoài ra bạn đã trả nợ: **${fmtVND(r.totalDebtRepaid)}**.`);
        }
      }
    } else if (r.tool === 'search_transactions') {
      lines.push(`Tìm thấy **${r.totalMatched} giao dịch** khớp điều kiện với tổng giá trị **${fmtVND(r.totalAmount)}**.`);
    }
  }
  return lines.join('\n\n') || 'Mình đã tra cứu sổ chi tiêu của bạn — hãy xem các số liệu và giao dịch đính kèm bên dưới nhé.';
}

/**
 * Main entrypoint: Trả lời câu hỏi tài chính cá nhân
 */
export async function answerFinanceQuestion({ message, history = [], apiKey }) {
  const cleanMessage = String(message || '').trim();
  if (!cleanMessage) {
    throw new Error('Vui lòng nhập câu hỏi tài chính của bạn');
  }

  const snapshot = await loadFinanceSnapshot();
  const vnTime = getVietnamTimeParts();
  const dh = getDateHelpers(vnTime.isoDate);

  const safeHistory = Array.isArray(history)
    ? history
        .slice(-6)
        .filter((m) => m && typeof m.content === 'string' && (m.role === 'user' || m.role === 'assistant'))
        .map((m) => `${m.role === 'user' ? 'Người dùng' : 'Trợ lý'}: ${m.content.slice(0, 260)}`)
        .join('\n')
    : '';

  const catList = snapshot.categories.map((c) => `- "${c.id}": "${c.name}" (${c.type})`).join('\n');
  const accList = snapshot.accounts.map((a) => `- "${a.id}": "${a.name}"`).join('\n');

  // BƯỚC 1: Lập kế hoạch gọi Tool bằng Gemini Flash (hoặc Local NLU Fallback)
  let plannedCalls = null;
  if (apiKey) {
    const planPrompt = `Bạn là bộ định tuyến truy vấn tài chính cho ứng dụng SmartSpend (Việt Nam).
Hôm nay (giờ VN): ${dh.today}.
- Tuần này: ${dh.thisWeekStart} đến ${dh.thisWeekEnd}
- Tuần trước: ${dh.lastWeekStart} đến ${dh.lastWeekEnd}
- Tháng này: ${dh.thisMonthStart} đến ${dh.thisMonthEnd}
- Tháng trước: ${dh.lastMonthStart} đến ${dh.lastMonthEnd}

DANH MỤC HIỆN CÓ:
${catList}

TÀI KHOẢN / VÍ HIỆN CÓ:
${accList}

${safeHistory ? `NGỮ CẢNH HỘI THOẠI GẦN NHẤT:\n${safeHistory}\n` : ''}
CÂU HỎI MỚI CỦA NGƯỜI DÙNG: """${cleanMessage}"""

CHỌN 1 ĐẾN 2 TOOL PHÙ HỢP NHẤT TRONG 5 TOOL SAU:
1. "get_spending_summary": { "startDate": "YYYY-MM-DD"|null, "endDate": "YYYY-MM-DD"|null, "categoryIds": [string], "keywords": [string], "accountId": string|null, "type": "EXPENSE"|"INCOME"|"ALL" }
   - QUY TẮC QUAN TRỌNG:
     * Nếu người dùng hỏi theo TÀI KHOẢN / VÍ / NGÂN HÀNG cụ thể (VD: "qua Viettel Money", "bằng Techcombank", "ví tiền mặt", "Agribank"): BẮT BUỘC điền đúng "accountId" từ danh sách TÀI KHOẢN / VÍ HIỆN CÓ ở trên.
     * Chỉ dùng categoryIds (và để keywords: []) khi hỏi theo NHÓM DANH MỤC RỘNG (VD: "ăn uống", "cà phê và đi chơi", "mua sắm").
     * Khi hỏi một MỤC CON CỤ THỂ bên trong danh mục (VD: "ăn sáng", "ăn trưa", "ăn tối", "trà sữa", "chè", "tiền nhà", "tiền điện", "musicbox", "photoboot", "grab", "shopee"): BẮT BUỘC đặt keywords (VD: ["ăn sáng"]) và để categoryIds: [] để lọc chính xác từng giao dịch có mô tả khớp từ khóa, TUYỆT ĐỐI KHÔNG chọn cả danh mục cha "Cơm & Đồ ăn".
2. "search_transactions": { "startDate": "YYYY-MM-DD"|null, "endDate": "YYYY-MM-DD"|null, "keyword": string, "categoryIds": [string], "accountId": string|null, "type": "EXPENSE"|"INCOME"|"ALL", "sortBy": "amount_desc"|"date_desc", "limit": number }
   - Dùng khi hỏi liệt kê giao dịch cụ thể, giao dịch lớn nhất, hay tìm tên quán/người cụ thể.
3. "compare_periods": { "periodALabel": string, "periodAStart": "YYYY-MM-DD", "periodAEnd": "YYYY-MM-DD", "periodBLabel": string, "periodBStart": "YYYY-MM-DD", "periodBEnd": "YYYY-MM-DD", "categoryIds": [string], "keywords": [string], "accountId": string|null }
   - Dùng khi so sánh 2 khoảng thời gian (tháng này vs tháng trước, tuần này vs tuần trước).
4. "get_accounts_and_savings": {}
   - Dùng khi hỏi số dư các ví, tổng tiền hiện có, hoặc quỹ tiết kiệm hiện tại.
5. "get_debt_and_loan_summary": { "startDate": "YYYY-MM-DD"|null, "endDate": "YYYY-MM-DD"|null, "keyword": string }
   - Dùng khi hỏi về cho vay, trả hộ bạn bè, thu hồi nợ, trả nợ.

Trả về DUY NHẤT một JSON hợp lệ:
{ "calls": [ { "tool": string, "args": object } ] }`;

    const planText = await callGeminiParallel({
      apiKey,
      prompt: planPrompt,
      jsonMode: true,
      timeoutMs: 12000,
      temperature: 0.1
    });

    if (planText) {
      try {
        const parsed = JSON.parse(planText);
        if (Array.isArray(parsed?.calls) && parsed.calls.length > 0) {
          plannedCalls = parsed.calls.slice(0, 2);
        }
      } catch {}
    }
  }

  if (!plannedCalls || plannedCalls.length === 0) {
    plannedCalls = buildLocalToolPlan(cleanMessage, snapshot.categories, snapshot.accounts, dh);
  }

  // BƯỚC 2: Chạy các Read-only Tools trực tiếp trên dữ liệu thật
  const toolResults = plannedCalls.map((call) => executeFinanceTool(snapshot, call.tool, call.args || {}));
  const usedTools = toolResults.map((r) => r.tool);
  const metrics = buildMetricsFromResults(toolResults);

  // Gom danh sách giao dịch dẫn chứng (tối đa 8, không trùng id)
  const seenTx = new Set();
  const evidenceTxs = [];
  for (const r of toolResults) {
    for (const tx of r.transactions || []) {
      if (!seenTx.has(tx.id) && evidenceTxs.length < 8) {
        seenTx.add(tx.id);
        evidenceTxs.push(tx);
      }
    }
  }

  // BƯỚC 3: Tổng hợp câu trả lời tiếng Việt tự nhiên dựa trên số liệu thật 100%
  let reply = '';
  if (apiKey) {
    const compactResults = toolResults.map((r) => ({
      ...r,
      transactions: (r.transactions || []).slice(0, 5).map((t) => ({
        date: t.date_iso,
        desc: t.description,
        cat: t.category_name,
        amount: t.amount,
        type: t.type,
        acc: t.account_name
      }))
    }));

    const answerPrompt = `Bạn là trợ lý tài chính cá nhân thông minh của SmartSpend (Việt Nam).
Câu hỏi của người dùng: """${cleanMessage}"""
Hôm nay: ${dh.today}.

KẾT QUẢ TRUY VẤN THẬT TỪ CƠ SỞ DỮ LIỆU (CHÍNH XÁC 100%):
${JSON.stringify(compactResults)}

YÊU CẦU TRẢ LỜI:
- Trả lời trực tiếp vào trọng tâm bằng tiếng Việt tự nhiên, thân thiện, ngắn gọn (tối đa 5-6 dòng).
- TUYỆT ĐỐI chỉ sử dụng các con số có trong KẾT QUẢ TRUY VẤN ở trên, KHÔNG tự bịa hay cộng nhẩm lại sai lệch.
- Định dạng tiền tệ rõ ràng (VD: **420.000 ₫**), dùng gạch đầu dòng "• " nếu có phân rã theo danh mục hoặc ví.
- Nếu kết quả là 0 giao dịch, báo rõ không có khoản nào khớp trong khoảng thời gian đó.
- Không cần liệt kê lại toàn bộ bảng giao dịch dài vì giao diện đã hiển thị thẻ giao dịch dẫn chứng bên dưới.`;

    const aiReply = await callGeminiParallel({
      apiKey,
      prompt: answerPrompt,
      jsonMode: false,
      timeoutMs: 12000,
      temperature: 0.25
    });
    if (aiReply) {
      reply = aiReply;
    }
  }

  if (!reply) {
    reply = buildFallbackReply(toolResults);
  }

  return {
    success: true,
    reply,
    metrics,
    transactions: evidenceTxs,
    usedTools
  };
}
