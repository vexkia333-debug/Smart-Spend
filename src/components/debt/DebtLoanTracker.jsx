import React, { useState, useMemo } from 'react';
import {
  HandCoins,
  ArrowDownRight,
  ArrowUpRight,
  CheckCircle2,
  Clock,
  Search,
  Edit2,
  ChevronDown,
  ChevronUp
} from 'lucide-react';
import PaginationBar from '../common/PaginationBar.jsx';
import { formatVND, parseTxDate, formatTxTime } from '../../utils/formatters.js';

// Chuẩn hóa tên người (Title Case): "lộc" -> "Lộc", "anh tùng" -> "Anh Tùng"
function normalizePersonName(name) {
  if (!name) return 'Khác';
  return name.trim().toLowerCase().replace(/(?:^|\s)\S/g, (c) => c.toUpperCase());
}

function cleanExtractedName(raw) {
  if (!raw) return '';
  // Lưu ý: KHÔNG dùng \b với tiếng Việt có dấu (đ, ệ, ơ...) vì JS \b chỉ hiểu ASCII
  const cleaned = raw
    .trim()
    .split(/\s+(?:để|mua|tiền|đi|cho|với|về|hôm|ngày|tháng|làm|ăn|uống|trả|cơm|sash)(?:$|\s|[,.;:!?])/i)[0]
    .replace(/[,.;:!?]+$/g, '')
    .trim();
  // Giới hạn tối đa 3 từ để tránh lấy nhầm cả câu mô tả dài làm tên người
  const words = cleaned.split(/\s+/).filter(Boolean);
  if (words.length === 0 || words.length > 3) return '';
  return normalizePersonName(cleaned);
}

/**
 * Phân tích tên người & phân biệt khoản công nợ theo người vs khoản thu hồi/hoàn tiền lẻ
 */
function extractBorrowerInfo(desc, isLoan = false) {
  if (!desc || !desc.trim()) {
    return { name: 'Khác', isMisc: !isLoan };
  }
  const d = desc.trim();

  // Nhận diện giao dịch hoàn tiền ngân hàng / hoàn giao dịch / nhận tiền chung không gắn tên người
  if (
    !isLoan &&
    /^(?:hoan\s*tien|hoàn\s*tiền|revert|khác|nhận\s*tiền\s*(?:thừa|mua|đặt|ăn|góp|chung)?$)/i.test(d)
  ) {
    return { name: d, isMisc: true };
  }

  // 1. 'Cho X vay/mượn' hoặc 'X vay/mượn'
  let m = d.match(/(?:Cho\s+)?([A-Za-zÀ-ỹ\s]+?)\s+(?:vay|mượn)/i);
  if (m && m[1]) {
    const name = cleanExtractedName(m[1]);
    if (name) return { name, isMisc: false };
  }

  // 2. 'Trả hộ [tiền ăn cho] X' HOẶC 'Trả/Mua/Đóng [gì đó] hộ [cho] X' (VD: 'Trả tiền hoa hộ tân')
  m = d.match(/(?:Trả|Mua|Đóng|Chi)\s+(?:[A-Za-zÀ-ỹ\s]{0,24}?\s+)?hộ\s+(?:tiền\s+(?:ăn|uống)\s+)?(?:cho\s+)?([A-Za-zÀ-ỹ\s,]+)/i);
  if (m && m[1]) {
    const name = cleanExtractedName(m[1]);
    if (name && !/^(?:của|từ)$/i.test(name)) return { name, isMisc: false };
  }

  // 3. 'X trả nợ' / 'X trả tiền' / 'X ck' / 'X chuyển tiền'
  m = d.match(/^([A-Za-zÀ-ỹ\s]+?)\s+(?:trả\s*nợ|trả\s*tiền|trả\s*trước|trả|bắn\s*tiền|ck|chuyển\s*tiền|chuyển)/i);
  if (m && m[1]) {
    const candidate = cleanExtractedName(m[1]);
    if (candidate && !/^(?:Nhận|Tiền|Hoàn|Chuyển|Trả)$/i.test(candidate)) {
      return { name: candidate, isMisc: false };
    }
  }

  // 4. 'Trả nợ cho X'
  m = d.match(/Trả\s+nợ\s+(?:cho\s+)?([A-Za-zÀ-ỹ\s]+)/i);
  if (m && m[1]) {
    const name = cleanExtractedName(m[1]);
    if (name) return { name, isMisc: false };
  }

  // 5. '... của X ...' / '... từ X ...' (VD: "Nhận tiền hộ của Tân để...", "Nhận tiền trả sash của Lương")
  m = d.match(/(?:của|từ)\s+([A-Za-zÀ-ỹ\s]+)/i);
  if (m && m[1]) {
    const name = cleanExtractedName(m[1]);
    if (name) return { name, isMisc: false };
  }

  // 5.5. Khoản đặt cọc / hoàn cọc (VD: '500 cọc lễ phục tốt nghiệp' <-> 'Nhận tiền cọc lễ phục')
  m = d.match(/(?:đặt\s*)?cọc\s+([A-Za-zÀ-ỹ\s]+)/i);
  if (m && m[1]) {
    const core = m[1]
      .trim()
      .split(/\s+(?:tốt\s*nghiệp|tháng|ngày|hôm|cho|của|ở|tại)(?:$|\s|[,.;:!?])/i)[0]
      .trim();
    const coreWords = core.split(/\s+/).filter(Boolean).slice(0, 3).join(' ');
    if (coreWords) {
      return { name: normalizePersonName(`Cọc ${coreWords}`), isMisc: false };
    }
  }

  // 6. Nếu là khoản CHO VAY / TRẢ HỘ (cat_loan) -> luôn giữ ở nhóm chính để không bao giờ sót khoản phải thu!
  if (isLoan) {
    return { name: normalizePersonName(d), isMisc: false };
  }

  // 7. Nếu mô tả bắt đầu bằng "Anh/Chị/Em/Bạn + Tên" (VD: "Chị Châu cơm trưa")
  m = d.match(/^((?:Anh|Chị|Em|Bạn)\s+[A-Za-zÀ-ỹ]+)/i);
  if (m && m[1]) {
    return { name: normalizePersonName(m[1]), isMisc: false };
  }

  // 8. Nếu mô tả ngắn 1-2 từ toàn chữ cái và không phải từ chung chung (VD: "Nghĩa", "Đăng")
  const words = d.split(/\s+/).filter(Boolean);
  if (
    words.length <= 2 &&
    /^[A-Za-zÀ-ỹ\s]+$/.test(d) &&
    !/^(?:khác|nhận tiền|tiền thừa|hoàn tiền|trả tiền)$/i.test(d)
  ) {
    return { name: normalizePersonName(d), isMisc: false };
  }

  // Còn lại (nhận tiền mua đồ ăn lẩu, nhận tiền đặt làm sash, hoàn tiền GD...) -> Thu hồi & Hoàn tiền lẻ
  return { name: d, isMisc: true };
}

/**
 * Tính dư nợ theo từng đợt theo dòng thời gian (Chronological Running Balance):
 * - Khi đang có nợ (currentDebt > 0) mà người vay trả vượt gốc: chốt tất toán đợt cũ (currentDebt = 0),
 *   phần vượt được khóa vào interestEarned (lãi/cảm ơn), KHÔNG cấn trừ vào khoản vay đợt mới về sau.
 * - Khi chưa có nợ (currentDebt === 0) mà nhận tiền trước (VD: gửi 350k nhờ mua hộ 300k):
 *   giữ tạm ở advanceCredit để cấn trừ cho khoản chi hộ ngay sau đó.
 */
function computePersonDebtCycles(txs = []) {
  const chronological = [...txs].sort((a, b) => {
    const tA = parseTxDate(a.transaction_time, a.created_at).getTime() || 0;
    const tB = parseTxDate(b.transaction_time, b.created_at).getTime() || 0;
    return tA - tB;
  });

  let currentDebt = 0;
  let advanceCredit = 0;
  let interestEarned = 0;
  const openLoans = [];
  const loanStatusMap = {};

  for (const tx of chronological) {
    const amt = Number(tx.amount || 0);
    if (tx.category_id === 'cat_loan') {
      let rem = amt;
      if (advanceCredit > 0) {
        const used = Math.min(advanceCredit, rem);
        advanceCredit -= used;
        rem -= used;
      }
      currentDebt += rem;
      const entry = { id: tx.id, amount: amt, remaining: rem };
      loanStatusMap[tx.id] = entry;
      if (rem > 0) openLoans.push(entry);
    } else {
      // cat_debt_collect
      if (currentDebt > 0) {
        let pay = amt;
        while (pay > 0 && openLoans.length > 0) {
          const head = openLoans[0];
          const applied = Math.min(head.remaining, pay);
          head.remaining -= applied;
          pay -= applied;
          if (head.remaining <= 0) openLoans.shift();
        }
        if (amt >= currentDebt) {
          interestEarned += amt - currentDebt;
          currentDebt = 0;
        } else {
          currentDebt -= amt;
        }
      } else {
        advanceCredit += amt;
      }
    }
  }

  return {
    balance: currentDebt,
    interestEarned,
    advanceCredit,
    loanStatusMap
  };
}

export default function DebtLoanTracker({
  transactions = [],
  onEditTransaction
}) {
  const [activeFilter, setActiveFilter] = useState('ALL'); // 'ALL' | 'LOAN' | 'COLLECT' | 'PEOPLE'
  const [searchQuery, setSearchQuery] = useState('');
  const [expandedPerson, setExpandedPerson] = useState(null);
  const [showMiscCollects, setShowMiscCollects] = useState(false);

  // Lọc tất cả giao dịch nợ (Cho vay & Thu hồi nợ) và sort đúng theo thời gian giao dịch
  const debtTransactions = useMemo(() => {
    return transactions
      .filter(
        (t) =>
          (t.category_id === 'cat_loan' || t.category_id === 'cat_debt_collect') &&
          t.status !== 'IGNORED'
      )
      .sort((a, b) => {
        const timeA = parseTxDate(a.transaction_time, a.created_at).getTime() || 0;
        const timeB = parseTxDate(b.transaction_time, b.created_at).getTime() || 0;
        return timeB - timeA;
      });
  }, [transactions]);

  // Nhóm theo người liên quan & tách riêng khoản thu hồi/hoàn tiền lẻ không gắn tên người
  const { peopleSummary, miscCollects, peopleMap, loanStatusMap } = useMemo(() => {
    const map = {};
    const misc = [];

    debtTransactions.forEach((t) => {
      const isLoan = t.category_id === 'cat_loan';
      const info = extractBorrowerInfo(t.description, isLoan);

      if (info.isMisc && !isLoan) {
        misc.push(t);
        return;
      }

      const person = info.name;
      if (!map[person]) {
        map[person] = {
          name: person,
          lent: 0,
          collected: 0,
          txCount: 0,
          txs: []
        };
      }
      if (isLoan) {
        map[person].lent += Number(t.amount || 0);
      } else {
        map[person].collected += Number(t.amount || 0);
      }
      map[person].txCount += 1;
      map[person].txs.push(t);
    });

    const allLoanStatuses = {};
    const summary = Object.values(map)
      .map((p) => {
        const cycle = computePersonDebtCycles(p.txs);
        Object.assign(allLoanStatuses, cycle.loanStatusMap);
        const isSettled = p.lent > 0 && cycle.balance === 0;
        return {
          ...p,
          balance: cycle.balance,
          interestEarned: cycle.interestEarned,
          advanceCredit: cycle.advanceCredit,
          isSettled
        };
      })
      .sort((a, b) => b.balance - a.balance || b.lent - a.lent || b.collected - a.collected);

    const lookup = {};
    summary.forEach((p) => {
      lookup[p.name] = p;
    });

    return { peopleSummary: summary, miscCollects: misc, peopleMap: lookup, loanStatusMap: allLoanStatuses };
  }, [debtTransactions]);

  // Thống kê tổng hợp chuẩn kế toán (không cấn trừ chéo tiền thu lẻ sang khoản nợ của người khác)
  const stats = useMemo(() => {
    const loanTxs = debtTransactions.filter((t) => t.category_id === 'cat_loan');
    const collectTxs = debtTransactions.filter((t) => t.category_id === 'cat_debt_collect');

    const totalLoans = loanTxs.reduce((sum, t) => sum + Number(t.amount || 0), 0);
    const totalCollected = collectTxs.reduce((sum, t) => sum + Number(t.amount || 0), 0);
    const remaining = peopleSummary.reduce((sum, p) => sum + p.balance, 0);
    const owingCount = peopleSummary.filter((p) => p.balance > 0).length;
    const recoveredOnLoans = Math.max(0, totalLoans - remaining);
    const recoveryRate =
      totalLoans > 0 ? Math.min(100, Math.round((recoveredOnLoans / totalLoans) * 100)) : 100;
    const miscTotal = miscCollects.reduce((sum, t) => sum + Number(t.amount || 0), 0);

    return {
      totalLoans,
      loanCount: loanTxs.length,
      totalCollected,
      collectCount: collectTxs.length,
      remaining,
      owingCount,
      recoveryRate,
      miscTotal
    };
  }, [debtTransactions, peopleSummary, miscCollects]);

  // Danh sách giao dịch hiển thị theo bộ lọc và tìm kiếm
  const [txPage, setTxPage] = useState(1);
  const [txPageSize, setTxPageSize] = useState(5);

  const filteredTxs = useMemo(() => {
    return debtTransactions.filter((t) => {
      if (activeFilter === 'LOAN' && t.category_id !== 'cat_loan') return false;
      if (activeFilter === 'COLLECT' && t.category_id !== 'cat_debt_collect') return false;
      if (searchQuery.trim()) {
        const q = searchQuery.toLowerCase();
        const desc = (t.description || '').toLowerCase();
        const bank = (t.bank_name || '').toLowerCase();
        return desc.includes(q) || bank.includes(q);
      }
      return true;
    });
  }, [debtTransactions, activeFilter, searchQuery]);

  return (
    <section className="glass-panel debt-tracker-card">
      {/* Header */}
      <div className="debt-tracker-header">
        <div className="debt-tracker-title-group">
          <div className="debt-tracker-icon">
            <HandCoins size={20} />
          </div>
          <div>
            <h3 className="debt-tracker-title">Sổ theo dõi Cho vay &amp; Thu hồi nợ</h3>
            <p className="debt-tracker-subtitle">
              Đối soát chính xác theo từng người — không cấn trừ chéo giữa các khoản lẻ
            </p>
          </div>
        </div>
      </div>

      {/* 3 KPI Cards */}
      <div className="debt-kpi-grid">
        <div className="debt-kpi-card is-loan">
          <div className="debt-kpi-top">
            <span className="debt-kpi-label">Tổng đã Cho vay / Trả hộ</span>
            <span className="debt-kpi-icon-badge is-loan">
              <ArrowDownRight size={15} />
            </span>
          </div>
          <div className="debt-kpi-value is-loan tabular-nums">{formatVND(stats.totalLoans)}</div>
          <span className="debt-kpi-hint">{stats.loanCount} khoản đã chi tiền ra</span>
        </div>

        <div className="debt-kpi-card is-collect">
          <div className="debt-kpi-top">
            <span className="debt-kpi-label">Đã thu hồi / Nhận lại</span>
            <span className="debt-kpi-icon-badge is-collect">
              <ArrowUpRight size={15} />
            </span>
          </div>
          <div className="debt-kpi-value is-collect tabular-nums">
            {formatVND(stats.totalCollected)}
          </div>
          <span className="debt-kpi-hint">
            {stats.collectCount} lần nhận tiền
            {miscCollects.length > 0 ? ` (gồm ${miscCollects.length} khoản lẻ)` : ''}
          </span>
        </div>

        <div className={`debt-kpi-card is-remaining ${stats.remaining === 0 ? 'is-clear' : ''}`}>
          <div className="debt-kpi-top">
            <span className="debt-kpi-label">Còn cần thu hồi (Phải thu)</span>
            <span className={`debt-kpi-rate-pill ${stats.remaining === 0 ? 'is-clear' : ''}`}>
              {stats.recoveryRate}% hoàn trả
            </span>
          </div>
          <div
            className={`debt-kpi-value is-remaining tabular-nums ${stats.remaining === 0 ? 'is-clear' : ''}`}
          >
            {formatVND(stats.remaining)}
          </div>
          <span className="debt-kpi-hint">
            {stats.remaining === 0
              ? 'Toàn bộ khoản cho vay đã được tất toán!'
              : `Còn ${stats.owingCount} khoản/người đang chờ hoàn trả`}
          </span>
        </div>
      </div>

      {/* Toolbar: Segmented Tab Filters & Search */}
      <div className="debt-toolbar">
        <div className="debt-tabs-bar">
          {[
            { id: 'ALL', label: 'Tất cả', count: debtTransactions.length },
            { id: 'LOAN', label: 'Cho vay', count: stats.loanCount },
            { id: 'COLLECT', label: 'Thu hồi', count: stats.collectCount },
            { id: 'PEOPLE', label: 'Theo người', count: peopleSummary.length }
          ].map((tab) => (
            <button
              key={tab.id}
              type="button"
              className={`debt-tab-btn ${activeFilter === tab.id ? 'active' : ''}`}
              onClick={() => {
                setActiveFilter(tab.id);
                setTxPage(1);
              }}
            >
              <span>{tab.label}</span>
              <span className="debt-tab-count">{tab.count}</span>
            </button>
          ))}
        </div>

        {activeFilter !== 'PEOPLE' && (
          <div className="debt-search-wrap">
            <Search size={14} className="debt-search-icon" />
            <input
              type="text"
              className="debt-search-input"
              placeholder="Tìm theo tên, ghi chú..."
              value={searchQuery}
              onChange={(e) => {
                setSearchQuery(e.target.value);
                setTxPage(1);
              }}
            />
          </div>
        )}
      </div>

      {/* Main Content: Views */}
      {activeFilter === 'PEOPLE' ? (
        <>
          <div className="debt-people-grid">
            {peopleSummary.map((p) => {
              const firstLetter = p.name ? p.name.charAt(0).toUpperCase() : '?';
              const isExpanded = expandedPerson === p.name;
              const isOwing = p.balance > 0;

              return (
                <div
                  key={p.name}
                  className={`debt-person-card ${isOwing ? 'is-owing' : ''}`}
                >
                  <div
                    className="debt-person-header"
                    onClick={() => setExpandedPerson(isExpanded ? null : p.name)}
                    role="button"
                    tabIndex={0}
                    onKeyDown={(e) => {
                      if (e.key === 'Enter' || e.key === ' ') {
                        e.preventDefault();
                        setExpandedPerson(isExpanded ? null : p.name);
                      }
                    }}
                  >
                    <div className="debt-person-identity">
                      <div
                        className={`debt-person-avatar ${isOwing ? 'is-owing' : p.isSettled ? 'is-settled' : ''}`}
                      >
                        {firstLetter}
                      </div>
                      <div className="debt-person-name-wrap">
                        <h4 className="debt-person-name" title={p.name}>
                          {p.name}
                        </h4>
                        <span className="debt-person-meta">
                          <span>{p.txCount} giao dịch</span>
                          {isExpanded ? <ChevronUp size={12} /> : <ChevronDown size={12} />}
                        </span>
                      </div>
                    </div>

                    <div className="debt-person-badges">
                      {isOwing ? (
                        <span className="debt-status-badge is-owing">Đang nợ</span>
                      ) : p.isSettled ? (
                        <span className="debt-status-badge is-settled">Đã tất toán ✓</span>
                      ) : (
                        <span className="debt-status-badge is-collect-only">Thu hồi</span>
                      )}
                      {p.interestEarned > 0 && (
                        <span className="debt-overpaid-tag tabular-nums">
                          Lãi +{formatVND(p.interestEarned)}
                        </span>
                      )}
                      {p.interestEarned === 0 && p.advanceCredit > 0 && (
                        <span className="debt-overpaid-tag tabular-nums">
                          Dư +{formatVND(p.advanceCredit)}
                        </span>
                      )}
                    </div>
                  </div>

                  <div className="debt-person-stats">
                    <div className="debt-stat-col">
                      <span className="debt-stat-lbl">Đã cho vay</span>
                      <strong className="debt-stat-val is-loan tabular-nums">
                        {formatVND(p.lent)}
                      </strong>
                    </div>
                    <div className="debt-stat-col">
                      <span className="debt-stat-lbl">Đã thu hồi</span>
                      <strong className="debt-stat-val is-collect tabular-nums">
                        {formatVND(p.collected)}
                      </strong>
                    </div>
                    <div className="debt-stat-col align-right">
                      <span className="debt-stat-lbl">Còn nợ</span>
                      <strong
                        className={`debt-stat-val tabular-nums ${isOwing ? 'is-owing' : 'is-collect'}`}
                      >
                        {formatVND(p.balance)}
                      </strong>
                    </div>
                  </div>

                  {isExpanded && (
                    <div className="debt-person-txs">
                      {p.txs.map((tx) => {
                        const isLoanTx = tx.category_id === 'cat_loan';
                        return (
                          <div key={tx.id} className="debt-mini-tx">
                            <div className="debt-mini-tx-info">
                              <div className="debt-mini-tx-desc">
                                {tx.description || (isLoanTx ? 'Cho vay / Trả hộ' : 'Thu hồi nợ')}
                              </div>
                              <div className="debt-mini-tx-time">
                                {formatTxTime(tx.transaction_time, tx.created_at) || 'Gần đây'}
                                {tx.bank_name ? ` • ${tx.bank_name}` : ''}
                              </div>
                            </div>
                            <div className="debt-mini-tx-right">
                              <span
                                className={`debt-mini-tx-amt tabular-nums ${isLoanTx ? 'is-loan' : 'is-collect'}`}
                              >
                                {isLoanTx ? '-' : '+'}
                                {formatVND(tx.amount)}
                              </span>
                              {onEditTransaction && (
                                <button
                                  type="button"
                                  className="debt-mini-edit-btn"
                                  onClick={(e) => {
                                    e.stopPropagation();
                                    onEditTransaction(tx);
                                  }}
                                  title="Chỉnh sửa giao dịch"
                                >
                                  <Edit2 size={12} />
                                </button>
                              )}
                            </div>
                          </div>
                        );
                      })}
                    </div>
                  )}
                </div>
              );
            })}
          </div>

          {/* Khu vực thu gọn: Thu hồi & Hoàn tiền lẻ (không gắn tên người) */}
          {miscCollects.length > 0 && (
            <div className="debt-misc-box">
              <button
                type="button"
                className="debt-misc-toggle"
                onClick={() => setShowMiscCollects((v) => !v)}
              >
                <div>
                  <div className="debt-misc-title">
                    Thu hồi &amp; Hoàn tiền lẻ ({miscCollects.length} khoản)
                  </div>
                  <div className="debt-misc-sub">
                    Các khoản góp tiền chung, hoàn tiền ngân hàng không gắn tên người vay
                  </div>
                </div>
                <div className="debt-misc-right tabular-nums">
                  <span>+{formatVND(stats.miscTotal)}</span>
                  {showMiscCollects ? <ChevronUp size={16} /> : <ChevronDown size={16} />}
                </div>
              </button>

              {showMiscCollects && (
                <div className="debt-misc-list">
                  {miscCollects.map((tx) => (
                    <div key={tx.id} className="debt-mini-tx">
                      <div className="debt-mini-tx-info">
                        <div className="debt-mini-tx-desc">{tx.description || 'Thu hồi / Hoàn tiền'}</div>
                        <div className="debt-mini-tx-time">
                          {formatTxTime(tx.transaction_time, tx.created_at) || 'Gần đây'}
                          {tx.bank_name ? ` • ${tx.bank_name}` : ''}
                        </div>
                      </div>
                      <div className="debt-mini-tx-right">
                        <span className="debt-mini-tx-amt is-collect tabular-nums">
                          +{formatVND(tx.amount)}
                        </span>
                        {onEditTransaction && (
                          <button
                            type="button"
                            className="debt-mini-edit-btn"
                            onClick={() => onEditTransaction(tx)}
                            title="Chỉnh sửa giao dịch"
                          >
                            <Edit2 size={12} />
                          </button>
                        )}
                      </div>
                    </div>
                  ))}
                </div>
              )}
            </div>
          )}
        </>
      ) : (
        /* View 2: Danh sách giao dịch nợ chi tiết */
        <div className="debt-tx-list">
          {filteredTxs.length === 0 ? (
            <div style={{ textAlign: 'center', padding: '28px 0', color: 'var(--text-muted)' }}>
              Không có giao dịch nào phù hợp với bộ lọc.
            </div>
          ) : (
            <>
              {filteredTxs
                .slice(
                  (Math.max(1, Math.min(txPage, Math.max(1, Math.ceil(filteredTxs.length / txPageSize)))) - 1) *
                    txPageSize,
                  Math.max(1, Math.min(txPage, Math.max(1, Math.ceil(filteredTxs.length / txPageSize)))) *
                    txPageSize
                )
                .map((t) => {
                  const isLoan = t.category_id === 'cat_loan';
                  const info = extractBorrowerInfo(t.description, isLoan);
                  const personInfo = peopleMap[info.name];
                  const txLoanStatus = isLoan ? loanStatusMap[t.id] : null;
                  const isSettled = txLoanStatus
                    ? txLoanStatus.remaining <= 0
                    : Boolean(personInfo && personInfo.isSettled);
                  const txRemaining = txLoanStatus ? txLoanStatus.remaining : (personInfo?.balance || 0);

                  return (
                    <div key={t.id} className="cat-breakdown-row debt-tx-row">
                      <div className="debt-tx-main">
                        <div className={`debt-tx-icon-box ${isLoan ? 'is-loan' : 'is-collect'}`}>
                          {isLoan ? <ArrowDownRight size={17} /> : <ArrowUpRight size={17} />}
                        </div>

                        <div style={{ minWidth: 0 }}>
                          <div style={{ display: 'flex', alignItems: 'center', flexWrap: 'wrap', gap: '6px' }}>
                            <span style={{ fontWeight: 700, fontSize: '0.9rem', color: 'var(--text-main)' }}>
                              {t.description || (isLoan ? 'Khoản cho vay' : 'Thu hồi nợ')}
                            </span>
                            <span className={`debt-tx-type-pill ${isLoan ? 'is-loan' : 'is-collect'}`}>
                              {isLoan ? 'Cho vay / Trả hộ' : 'Thu nợ'}
                            </span>
                          </div>
                          <div
                            style={{
                              display: 'flex',
                              alignItems: 'center',
                              gap: '8px',
                              marginTop: '3px',
                              fontSize: '0.74rem',
                              color: 'var(--text-dim)'
                            }}
                          >
                            <span style={{ display: 'inline-flex', alignItems: 'center', gap: '4px' }}>
                              <Clock size={12} />
                              <span>{formatTxTime(t.transaction_time, t.created_at) || 'Gần đây'}</span>
                            </span>
                            {t.bank_name && <span>• {t.bank_name}</span>}
                          </div>
                        </div>
                      </div>

                      <div className="debt-tx-actions">
                        <div
                          className="tabular-nums"
                          style={{
                            fontWeight: 800,
                            fontSize: '0.96rem',
                            color: isLoan ? '#f43f5e' : '#10b981'
                          }}
                        >
                          {isLoan ? '-' : '+'}
                          {formatVND(t.amount)}
                        </div>

                        <div style={{ display: 'flex', alignItems: 'center', gap: '6px' }}>
                          {isLoan ? (
                            isSettled ? (
                              <span className="debt-status-badge is-settled">
                                <CheckCircle2 size={12} />
                                <span>Đã thu đủ</span>
                              </span>
                            ) : (
                              <span className="debt-status-badge is-owing">
                                <Clock size={12} />
                                <span>
                                  Chờ hoàn trả
                                  {txRemaining > 0 && txRemaining < Number(t.amount || 0)
                                    ? ` (còn ${formatVND(txRemaining)})`
                                    : ''}
                                </span>
                              </span>
                            )
                          ) : (
                            <span className="debt-status-badge is-collect-only">
                              <CheckCircle2 size={12} />
                              <span>{info.isMisc ? 'Thu hồi lẻ' : 'Đã đối soát'}</span>
                            </span>
                          )}

                          {onEditTransaction && (
                            <button
                              type="button"
                              className="debt-tx-edit-btn"
                              onClick={() => onEditTransaction(t)}
                              title="Chỉnh sửa giao dịch"
                            >
                              <Edit2 size={12} />
                              <span>Sửa</span>
                            </button>
                          )}
                        </div>
                      </div>
                    </div>
                  );
                })}
              <PaginationBar
                totalItems={filteredTxs.length}
                currentPage={Math.max(1, Math.min(txPage, Math.max(1, Math.ceil(filteredTxs.length / txPageSize))))}
                pageSize={txPageSize}
                onPageChange={setTxPage}
                onPageSizeChange={(size) => {
                  setTxPageSize(size);
                  setTxPage(1);
                }}
                pageSizeOptions={[5, 10, 20]}
                itemLabel="khoản"
              />
            </>
          )}
        </div>
      )}
    </section>
  );
}
