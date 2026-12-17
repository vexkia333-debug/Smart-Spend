/**
 * Bộ công cụ truy vấn dữ liệu tài chính CHỈ ĐỌC (Read-only Finance Tools)
 * Mọi phép cộng/trừ/lọc/so sánh đều thực hiện trực tiếp bằng code trên dữ liệu Turso DB
 * theo đúng quy ước danh mục của SmartSpend (tách chuyển khoản nội bộ, trả hộ/thu nợ, quỹ tiết kiệm).
 */
import { db } from '../db.js';
import { getVietnamTimeParts, parseTxDateToISO } from '../utils/time.js';

const NON_LIVING_EXPENSE_CATS = new Set(['cat_loan', 'cat_debt_repay', 'cat_savings']);
const NON_LIVING_INCOME_CATS = new Set(['cat_debt_collect', 'cat_savings_withdraw']);

function normalizeText(str = '') {
  return String(str)
    .toLowerCase()
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/đ/g, 'd')
    .trim();
}

function escapeRegex(str = '') {
  return String(str).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function containsWholeKeyword(haystack, keyword) {
  const nHay = normalizeText(haystack);
  const nKw = normalizeText(keyword);
  if (!nHay || !nKw) return false;
  const re = new RegExp(`(?:^|[^a-z0-9])${escapeRegex(nKw)}(?:[^a-z0-9]|$)`, 'i');
  return re.test(nHay);
}

function isTransferCat(catId) {
  return Boolean(catId && String(catId).startsWith('cat_transfer_'));
}

function isLivingExpense(tx) {
  return (
    tx.type === 'EXPENSE' &&
    tx.status !== 'IGNORED' &&
    !isTransferCat(tx.category_id) &&
    !NON_LIVING_EXPENSE_CATS.has(tx.category_id)
  );
}

function isLivingIncome(tx) {
  return (
    tx.type === 'INCOME' &&
    tx.status !== 'IGNORED' &&
    !isTransferCat(tx.category_id) &&
    !NON_LIVING_INCOME_CATS.has(tx.category_id)
  );
}

function txToCompactItem(tx) {
  return {
    id: tx.id,
    amount: Number(tx.amount || 0),
    type: tx.type,
    description: tx.description || tx.category_name || 'Giao dịch',
    category_id: tx.category_id,
    category_name: tx.category_name || 'Khác',
    category_color: tx.category_color || '#64748b',
    account_id: tx.account_id,
    account_name: tx.account_name || tx.bank_name || 'Ví',
    bank_name: tx.bank_name || '',
    status: tx.status,
    transaction_time: tx.transaction_time,
    created_at: tx.created_at,
    date_iso: parseTxDateToISO(tx)
  };
}

export async function loadFinanceSnapshot() {
  const [transactions, categories, accounts] = await Promise.all([
    db.prepare(`
      SELECT t.*, c.name as category_name, c.color as category_color, c.icon as category_icon, a.name as account_name
      FROM transactions t
      LEFT JOIN categories c ON t.category_id = c.id
      LEFT JOIN accounts a ON t.account_id = a.id
      WHERE t.status != 'IGNORED'
      ORDER BY t.created_at DESC
    `).all(),
    db.prepare('SELECT id, name, type, color, icon FROM categories ORDER BY sort_order ASC, name ASC').all(),
    db.prepare('SELECT id, name, bank_code, balance, currency, color FROM accounts ORDER BY id ASC').all()
  ]);

  return { transactions, categories, accounts };
}

function filterByDateRange(txs, startDate, endDate) {
  return txs.filter((tx) => {
    const iso = parseTxDateToISO(tx);
    if (!iso) return false;
    if (startDate && iso < startDate) return false;
    if (endDate && iso > endDate) return false;
    return true;
  });
}

function matchesCategoryOrKeyword(tx, categoryIds = [], keywords = []) {
  const hasCats = Array.isArray(categoryIds) && categoryIds.length > 0;
  const hasKws = Array.isArray(keywords) && keywords.length > 0;
  if (!hasCats && !hasKws) return true;

  // Khi có từ khóa cụ thể (VD: "ăn sáng", "ăn tối", "trà sữa", "tiền nhà"):
  // Ưu tiên khớp trên description (chỉ fallback raw_content nếu description trống) để không khớp nhầm tên chủ TK/tin nhắn ngân hàng
  if (hasKws) {
    const targetText = tx.description && tx.description.trim() ? tx.description : (tx.raw_content || '');
    const kwMatch = keywords.some((kw) => containsWholeKeyword(targetText, kw));
    if (!kwMatch) return false;
    return hasCats ? categoryIds.includes(tx.category_id) : true;
  }

  return categoryIds.includes(tx.category_id);
}

/**
 * Tool 1: Tổng hợp chi tiêu / thu nhập trong khoảng thời gian, hỗ trợ gộp nhiều danh mục hoặc từ khóa
 */
export function runGetSpendingSummary(snapshot, args = {}) {
  const {
    startDate = null,
    endDate = null,
    categoryIds = [],
    keywords = [],
    accountId = null,
    type = 'EXPENSE' // 'EXPENSE' | 'INCOME' | 'ALL'
  } = args;

  let inRange = filterByDateRange(snapshot.transactions, startDate, endDate);
  let accountName = null;
  if (accountId) {
    const accObj = snapshot.accounts.find((a) => a.id === accountId);
    accountName = accObj?.name || accountId;
    inRange = inRange.filter((tx) => tx.account_id === accountId);
  }
  const hasFilter = (categoryIds?.length > 0) || (keywords?.length > 0);

  let matched = inRange.filter((tx) => {
    if (type === 'EXPENSE') {
      // Nếu người dùng hỏi cụ thể danh mục đặc biệt (vd cat_loan/cat_savings) vẫn cho phép lọc
      if (hasFilter && categoryIds?.includes(tx.category_id)) return tx.type === 'EXPENSE';
      return isLivingExpense(tx);
    }
    if (type === 'INCOME') {
      if (hasFilter && categoryIds?.includes(tx.category_id)) return tx.type === 'INCOME';
      return isLivingIncome(tx);
    }
    return !isTransferCat(tx.category_id);
  });

  if (hasFilter) {
    matched = matched.filter((tx) => matchesCategoryOrKeyword(tx, categoryIds, keywords));
  }

  let totalExpense = 0;
  let totalIncome = 0;
  const byCategoryMap = {};

  for (const tx of matched) {
    const amt = Number(tx.amount || 0);
    if (tx.type === 'EXPENSE') totalExpense += amt;
    else if (tx.type === 'INCOME') totalIncome += amt;

    const cName = tx.category_name || 'Khác';
    if (!byCategoryMap[cName]) {
      byCategoryMap[cName] = { categoryId: tx.category_id, name: cName, amount: 0, count: 0 };
    }
    byCategoryMap[cName].amount += amt;
    byCategoryMap[cName].count += 1;
  }

  const totalAmount = type === 'INCOME' ? totalIncome : type === 'EXPENSE' ? totalExpense : totalExpense + totalIncome;
  const byCategory = Object.values(byCategoryMap)
    .sort((a, b) => b.amount - a.amount)
    .map((c) => ({
      ...c,
      sharePct: totalAmount > 0 ? Math.round((c.amount / totalAmount) * 100) : 0
    }));

  const topTransactions = [...matched]
    .sort((a, b) => Number(b.amount || 0) - Number(a.amount || 0))
    .slice(0, 8)
    .map(txToCompactItem);

  return {
    tool: 'get_spending_summary',
    startDate,
    endDate,
    accountId,
    accountName,
    type,
    totalAmount,
    totalExpense,
    totalIncome,
    netFlow: totalIncome - totalExpense,
    txCount: matched.length,
    byCategory,
    transactions: topTransactions
  };
}

/**
 * Tool 2: Tìm kiếm chi tiết giao dịch theo bộ lọc
 */
export function runSearchTransactions(snapshot, args = {}) {
  const {
    startDate = null,
    endDate = null,
    keyword = '',
    keywords = [],
    categoryIds = [],
    accountId = null,
    type = 'ALL', // 'EXPENSE' | 'INCOME' | 'ALL'
    sortBy = 'date_desc', // 'amount_desc' | 'date_desc'
    limit = 8
  } = args;

  const kwList = [...(Array.isArray(keywords) ? keywords : []), ...(keyword ? [keyword] : [])].filter(Boolean);
  let list = filterByDateRange(snapshot.transactions, startDate, endDate);

  if (type === 'EXPENSE' || type === 'INCOME') {
    list = list.filter((tx) => tx.type === type);
  }
  if (accountId) {
    list = list.filter((tx) => tx.account_id === accountId);
  }
  if (categoryIds?.length > 0 || kwList.length > 0) {
    list = list.filter((tx) => matchesCategoryOrKeyword(tx, categoryIds, kwList));
  }

  if (sortBy === 'amount_desc') {
    list.sort((a, b) => Number(b.amount || 0) - Number(a.amount || 0));
  } else {
    list.sort((a, b) => {
      const da = parseTxDateToISO(a);
      const dbStr = parseTxDateToISO(b);
      if (dbStr !== da) return dbStr.localeCompare(da);
      return String(b.created_at || '').localeCompare(String(a.created_at || ''));
    });
  }

  const totalAmount = list.reduce((s, t) => s + Number(t.amount || 0), 0);
  const safeLimit = Math.min(15, Math.max(1, Number(limit) || 8));

  return {
    tool: 'search_transactions',
    startDate,
    endDate,
    totalMatched: list.length,
    totalAmount,
    transactions: list.slice(0, safeLimit).map(txToCompactItem)
  };
}

/**
 * Tool 3: So sánh chi tiêu/thu nhập giữa 2 khoảng thời gian
 */
export function runComparePeriods(snapshot, args = {}) {
  const {
    periodALabel = 'Kỳ A',
    periodAStart,
    periodAEnd,
    periodBLabel = 'Kỳ B',
    periodBStart,
    periodBEnd,
    categoryIds = [],
    keywords = [],
    accountId = null
  } = args;

  const sumA = runGetSpendingSummary(snapshot, {
    startDate: periodAStart,
    endDate: periodAEnd,
    categoryIds,
    keywords,
    accountId,
    type: 'EXPENSE'
  });
  const sumB = runGetSpendingSummary(snapshot, {
    startDate: periodBStart,
    endDate: periodBEnd,
    categoryIds,
    keywords,
    accountId,
    type: 'EXPENSE'
  });

  const incA = runGetSpendingSummary(snapshot, {
    startDate: periodAStart,
    endDate: periodAEnd,
    accountId,
    type: 'INCOME'
  });
  const incB = runGetSpendingSummary(snapshot, {
    startDate: periodBStart,
    endDate: periodBEnd,
    accountId,
    type: 'INCOME'
  });

  const diffExpense = sumA.totalExpense - sumB.totalExpense;
  const diffExpensePct = sumB.totalExpense > 0 ? Math.round((diffExpense / sumB.totalExpense) * 100) : null;

  const catMapA = Object.fromEntries(sumA.byCategory.map((c) => [c.name, c.amount]));
  const catMapB = Object.fromEntries(sumB.byCategory.map((c) => [c.name, c.amount]));
  const allCatNames = new Set([...Object.keys(catMapA), ...Object.keys(catMapB)]);

  const categoryDiffs = [...allCatNames]
    .map((name) => {
      const a = catMapA[name] || 0;
      const b = catMapB[name] || 0;
      return { name, periodA: a, periodB: b, diff: a - b };
    })
    .sort((x, y) => Math.abs(y.diff) - Math.abs(x.diff))
    .slice(0, 6);

  return {
    tool: 'compare_periods',
    periodA: {
      label: periodALabel,
      startDate: periodAStart,
      endDate: periodAEnd,
      totalExpense: sumA.totalExpense,
      totalIncome: incA.totalIncome,
      txCount: sumA.txCount
    },
    periodB: {
      label: periodBLabel,
      startDate: periodBStart,
      endDate: periodBEnd,
      totalExpense: sumB.totalExpense,
      totalIncome: incB.totalIncome,
      txCount: sumB.txCount
    },
    diffExpense,
    diffExpensePct,
    categoryDiffs,
    transactions: sumA.transactions.slice(0, 5)
  };
}

/**
 * Tool 4: Số dư các ví & Quỹ tiết kiệm 2 chiều
 */
export function runGetAccountsAndSavings(snapshot) {
  const vnTime = getVietnamTimeParts();
  const curMonthPrefix = vnTime.isoDate.slice(0, 7);

  const accounts = snapshot.accounts.map((a) => ({
    id: a.id,
    name: a.name,
    bank_code: a.bank_code,
    balance: Number(a.balance || 0)
  }));
  const totalBalance = accounts.reduce((s, a) => s + a.balance, 0);

  const savingsTxs = snapshot.transactions.filter(
    (t) => t.category_id === 'cat_savings' || t.category_id === 'cat_savings_withdraw'
  );

  let totalDeposited = 0;
  let totalWithdrawn = 0;
  let thisMonthNet = 0;

  for (const t of savingsTxs) {
    const amt = Number(t.amount || 0);
    const isWithdraw = t.category_id === 'cat_savings_withdraw';
    if (isWithdraw) totalWithdrawn += amt;
    else totalDeposited += amt;

    if (parseTxDateToISO(t).startsWith(curMonthPrefix)) {
      thisMonthNet += isWithdraw ? -amt : amt;
    }
  }

  return {
    tool: 'get_accounts_and_savings',
    totalBalance,
    accounts,
    savingsFund: {
      totalSaved: totalDeposited - totalWithdrawn,
      totalDeposited,
      totalWithdrawn,
      thisMonthNet,
      count: savingsTxs.length
    },
    transactions: savingsTxs.slice(0, 6).map(txToCompactItem)
  };
}

/**
 * Tool 5: Tổng hợp Cho vay / Trả hộ, Thu hồi nợ và Trả nợ
 */
export function runGetDebtAndLoanSummary(snapshot, args = {}) {
  const { startDate = null, endDate = null, keyword = '' } = args;
  const debtCatIds = ['cat_loan', 'cat_debt_collect', 'cat_debt_repay'];
  const todayIso = getVietnamTimeParts().isoDate;

  let list = filterByDateRange(snapshot.transactions, startDate, endDate).filter((t) =>
    debtCatIds.includes(t.category_id)
  );

  if (keyword) {
    list = list.filter((t) => {
      const targetText = t.description && t.description.trim() ? t.description : (t.raw_content || '');
      return containsWholeKeyword(targetText, keyword);
    });
  }

  let totalLoanOut = 0;
  let totalDebtCollected = 0;
  let totalDebtRepaid = 0;
  const loanDates = [];

  const daysBetween = (fromIso, toIso) => {
    if (!fromIso || !toIso) return null;
    const d1 = new Date(`${fromIso}T00:00:00`);
    const d2 = new Date(`${toIso}T00:00:00`);
    if (isNaN(d1.getTime()) || isNaN(d2.getTime())) return null;
    return Math.max(0, Math.round((d2 - d1) / 86400000));
  };

  const chronological = [...list].sort((a, b) => {
    const da = parseTxDateToISO(a) || '';
    const db = parseTxDateToISO(b) || '';
    if (da !== db) return da.localeCompare(db);
    return String(a.created_at || '').localeCompare(String(b.created_at || ''));
  });

  let currentDebt = 0;
  let advanceCredit = 0;
  let interestOrBonus = 0;

  for (const t of chronological) {
    const amt = Number(t.amount || 0);
    const iso = parseTxDateToISO(t);
    if (t.category_id === 'cat_loan') {
      totalLoanOut += amt;
      if (iso) loanDates.push(iso);
      let rem = amt;
      if (advanceCredit > 0) {
        const used = Math.min(advanceCredit, rem);
        advanceCredit -= used;
        rem -= used;
      }
      currentDebt += rem;
    } else if (t.category_id === 'cat_debt_collect') {
      totalDebtCollected += amt;
      if (currentDebt > 0) {
        if (amt >= currentDebt) {
          interestOrBonus += amt - currentDebt;
          currentDebt = 0;
        } else {
          currentDebt -= amt;
        }
      } else {
        advanceCredit += amt;
      }
    } else if (t.category_id === 'cat_debt_repay') {
      totalDebtRepaid += amt;
    }
  }

  loanDates.sort();
  const oldestLoanDate = loanDates[0] || null;
  const latestLoanDate = loanDates[loanDates.length - 1] || null;

  return {
    tool: 'get_debt_and_loan_summary',
    todayIso,
    startDate,
    endDate,
    keyword: keyword || null,
    totalLoanOut,
    totalDebtCollected,
    totalDebtRepaid,
    netPendingReceivable: keyword ? currentDebt : Math.max(0, totalLoanOut - totalDebtCollected),
    interestOrBonus: keyword ? interestOrBonus : 0,
    oldestLoanDate,
    daysSinceOldestLoan: daysBetween(oldestLoanDate, todayIso),
    latestLoanDate,
    daysSinceLatestLoan: daysBetween(latestLoanDate, todayIso),
    txCount: list.length,
    transactions: list.slice(0, 8).map((t) => {
      const compact = txToCompactItem(t);
      return { ...compact, daysAgo: daysBetween(compact.date_iso, todayIso) };
    })
  };
}

export function executeFinanceTool(snapshot, toolName, args = {}) {
  switch (toolName) {
    case 'get_spending_summary':
      return runGetSpendingSummary(snapshot, args);
    case 'search_transactions':
      return runSearchTransactions(snapshot, args);
    case 'compare_periods':
      return runComparePeriods(snapshot, args);
    case 'get_accounts_and_savings':
      return runGetAccountsAndSavings(snapshot, args);
    case 'get_debt_and_loan_summary':
      return runGetDebtAndLoanSummary(snapshot, args);
    default:
      return runGetSpendingSummary(snapshot, args);
  }
}
