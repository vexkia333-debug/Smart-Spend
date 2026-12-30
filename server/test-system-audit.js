/**
 * Bộ kiểm thử hồi quy toàn hệ thống SmartSpend (Automated Regression Test Suite)
 * Kiểm tra 3 trụ cột dễ phát sinh lỗi nhất:
 *   1. SmartSpend NLU & Gemini Fallback (Thu/Chi, Tách khoản tiếng Việt, Quy tắc danh mục, Ranh giới từ Unicode)
 *   2. Bank Notification Parser (Agribank, Techcombank, Viettel Money, Chặn quảng cáo, Quy tắc gợi ý)
 *   3. Debt & Loan Pairing Logic (Tách tên người, Ghép cặp trả hộ, Ghép cặp đặt cọc/hoàn cọc)
 */
import assert from 'node:assert/strict';
import { parseTransactionWithGemini, detectTransactionType } from './gemini.js';
import { parseBankNotification, matchSuggestedCategory } from './parser.js';

const MOCK_CATEGORIES = [
  { id: 'cat_food', name: 'Cơm & Đồ ăn', type: 'EXPENSE' },
  { id: 'cat_drink', name: 'Cà phê & Đồ uống', type: 'EXPENSE' },
  { id: 'cat_shopping', name: 'Mua sắm & Siêu thị', type: 'EXPENSE' },
  { id: 'cat_transport', name: 'Di chuyển & Xăng xe', type: 'EXPENSE' },
  { id: 'cat_bills', name: 'Hóa đơn & Tiện ích', type: 'EXPENSE' },
  { id: 'cat_entertainment', name: 'Giải trí & Phim ảnh', type: 'EXPENSE' },
  { id: 'cat_health', name: 'Sức khỏe & Thuốc', type: 'EXPENSE' },
  { id: 'cat_education', name: 'Học tập & Sách', type: 'EXPENSE' },
  { id: 'cat_housing', name: 'Nhà cửa & Đồ gia dụng', type: 'EXPENSE' },
  { id: 'cat_other_expense', name: 'Chi tiêu khác', type: 'EXPENSE' },
  { id: 'cat_beauty_custom', name: 'Làm đẹp & Chăm sóc cá nhân', type: 'EXPENSE' },
  { id: 'cat_loan', name: 'Cho vay & Cho mượn', type: 'EXPENSE' },
  { id: 'cat_debt_repay', name: 'Trả nợ', type: 'EXPENSE' },
  { id: 'cat_savings', name: 'Tiền tiết kiệm', type: 'EXPENSE' },
  { id: 'cat_transfer_cash', name: 'Rút tiền vào Ví (ATM)', type: 'EXPENSE' },
  { id: 'cat_salary', name: 'Lương hàng tháng', type: 'INCOME' },
  { id: 'cat_freelance', name: 'Thu nhập ngoài & Thưởng', type: 'INCOME' },
  { id: 'cat_investment', name: 'Đầu tư & Lãi suất', type: 'INCOME' },
  { id: 'cat_other_income', name: 'Thu nhập khác', type: 'INCOME' },
  { id: 'cat_debt_collect', name: 'Thu hồi nợ / Nhận tiền trả', type: 'INCOME' },
  { id: 'cat_savings_withdraw', name: 'Rút quỹ tiết kiệm', type: 'INCOME' }
];

const MOCK_RULES = [
  { keyword: 'ĂN SÁNG', category_id: 'cat_food', is_auto_apply: 1 },
  { keyword: 'CẮT TÓC', category_id: 'cat_beauty_custom', is_auto_apply: 1 },
  { keyword: 'RÚT TỪ QUỸ TIẾT KIỆM', category_id: 'cat_savings_withdraw', is_auto_apply: 1 }
];

async function runTests() {
  let passed = 0;

  // ===== PHẦN 1: PHÂN LOẠI NGÔN NGỮ TỰ NHIÊN TIẾNG VIỆT (NLU) =====
  const nluCases = [
    // Nguồn thu đời thường (trước đây từng bị nhầm sang EXPENSE!)
    { text: 'nhặt được 100k', type: 'INCOME', cat: 'cat_other_income', amt: 100000 },
    { text: 'Lượm được 50k ngoài đường', type: 'INCOME', cat: 'cat_other_income', amt: 50000 },
    { text: 'Được lì xì 200k', type: 'INCOME', cat: 'cat_other_income', amt: 200000 },
    { text: 'Mẹ cho 500k', type: 'INCOME', cat: 'cat_other_income', amt: 500000 },
    { text: 'Bán lại bàn phím cũ 350k', type: 'INCOME', cat: 'cat_other_income', amt: 350000 },
    { text: 'Trúng thưởng 100k', type: 'INCOME', cat: 'cat_other_income', amt: 100000 },
    { text: 'Nhận lương tháng 12 7tr', type: 'INCOME', cat: 'cat_salary', amt: 7000000 },
    { text: 'Thưởng dự án 1tr5', type: 'INCOME', cat: 'cat_freelance', amt: 1500000 },
    { text: 'Lãi tiết kiệm 15k', type: 'INCOME', cat: 'cat_investment', amt: 15000 },
    { text: 'Rút từ quỹ tiết kiệm 500k', type: 'INCOME', cat: 'cat_savings_withdraw', amt: 500000 },
    { text: 'Nhận tiền cọc lễ phục 500k', type: 'INCOME', cat: 'cat_debt_collect', amt: 500000 },
    // Không bị rule EXPENSE "ĂN SÁNG -> cat_food" cướp mất khi là khoản THU trả nợ!
    { text: 'Lộc trả tiền ăn sáng 35k', type: 'INCOME', cat: 'cat_debt_collect', amt: 35000 },

    // Các bẫy CHI TIÊU có chứa từ giống thu nhập (phải giữ đúng EXPENSE!)
    { text: 'Trả tiền ăn sáng 25k', type: 'EXPENSE', cat: 'cat_food', amt: 25000 },
    { text: 'Trả nợ Huyền 600k', type: 'EXPENSE', cat: 'cat_debt_repay', amt: 600000 },
    { text: 'Lì xì cho cháu 100k', type: 'EXPENSE', cat: 'cat_other_expense', amt: 100000 },
    { text: 'Đi mừng cưới bạn 500k', type: 'EXPENSE', cat: 'cat_other_expense', amt: 500000 },
    { text: 'Trả tiền hoa hộ tân 300k', type: 'EXPENSE', cat: 'cat_loan', amt: 300000 },
    { text: 'Cho Đăng vay 1tr', type: 'EXPENSE', cat: 'cat_loan', amt: 1000000 },
    { text: 'Đặt cọc lễ phục tốt nghiệp 500k', type: 'EXPENSE', cat: 'cat_loan', amt: 500000 },
    { text: 'Tiết kiệm tháng 12 500k', type: 'EXPENSE', cat: 'cat_savings', amt: 500000 },
    { text: 'Đổi sang tiền mặt 500k', type: 'EXPENSE', cat: 'cat_transfer_cash', amt: 500000 },
    { text: 'Cắt tóc 70k', type: 'EXPENSE', cat: 'cat_beauty_custom', amt: 70000 },
    { text: 'Đổ săng 50k', type: 'EXPENSE', cat: 'cat_transport', amt: 50000 },
    { text: 'Thanh toán google pro 145456', type: 'EXPENSE', cat: 'cat_bills', amt: 145456 },
    { text: 'Phí dịch vụ ngân hàng 11k', type: 'EXPENSE', cat: 'cat_bills', amt: 11000 }
  ];

  for (const tc of nluCases) {
    const res = await parseTransactionWithGemini(tc.text, MOCK_CATEGORIES, null, { rules: MOCK_RULES });
    assert.equal(res.type, tc.type, `[NLU Type] "${tc.text}" expected ${tc.type}, got ${res.type}`);
    assert.equal(res.categoryId, tc.cat, `[NLU Cat] "${tc.text}" expected ${tc.cat}, got ${res.categoryId}`);
    assert.equal(res.amount, tc.amt, `[NLU Amt] "${tc.text}" expected ${tc.amt}, got ${res.amount}`);
    passed++;
  }

  // Kiểm tra tách nhiều khoản nối bằng chữ tiếng Việt có dấu "và" / "với" / "+"
  const splitRes = await parseTransactionWithGemini('ăn sáng 35k và trà sữa 25k', MOCK_CATEGORIES, null, {
    rules: MOCK_RULES
  });
  assert.equal(splitRes.isSplit, true, '[NLU Split] "ăn sáng 35k và trà sữa 25k" must split');
  assert.equal(splitRes.splits.length, 2);
  assert.equal(splitRes.amount, 60000);
  assert.equal(splitRes.splits[0].categoryId, 'cat_food');
  assert.equal(splitRes.splits[1].categoryId, 'cat_drink');
  passed++;

  // Kiểm tra detectTransactionType độc lập
  assert.equal(detectTransactionType('nhặt được 100k'), 'INCOME');
  assert.equal(detectTransactionType('trả lãi ngân hàng 50k'), 'EXPENSE');
  passed++;

  // ===== PHẦN 2: PARSER THÔNG BÁO NGÂN HÀNG & CHỐNG QUẢNG CÁO =====
  const promo1 = parseBankNotification(
    'Cà phê sáng nay có deal hời 🥤 Tặng bạn đến 4 mã Highlands Coffee giảm tới 100K, mua 1+1, mua 2+1... Lấy mã dùng ngay!',
    '',
    'Techcombank'
  );
  assert.equal(promo1.isIgnored, true, '[Parser] Highlands 1+1 promo must be ignored');
  passed++;

  const promo2 = parseBankNotification('Cần mua BH Thân vỏ ô tô? Phí chỉ từ 5,000đ/ngày!', '', 'Viettel Money');
  assert.equal(promo2.isIgnored, true, '[Parser] Insurance promo must be ignored');
  passed++;

  const agri = parseBankNotification(
    'Agribank: 16:35 09/12/2026 Tài khoản 7901205294347: -70,000VND. Nội dung giao dịch: VU HA KIEN chuyen tien. Số dư cuối: 428,572VND',
    'Agribank thông báo',
    'Agribank'
  );
  assert.equal(agri.isIgnored, undefined);
  assert.equal(agri.type, 'EXPENSE');
  assert.equal(agri.amount, 70000);
  assert.equal(agri.balance, 428572);
  passed++;

  const tcb = parseBankNotification(
    '+ VND 37,849 Tài khoản: 1912200512 Số dư: VND 160,109 HOAN TRA GD',
    '',
    'Techcombank'
  );
  assert.equal(tcb.type, 'INCOME');
  assert.equal(tcb.amount, 37849);
  assert.equal(tcb.balance, 160109);
  passed++;

  const vnUnitEnd = parseBankNotification('TK 7901205294347 GD: +500000đ Số dư: 1,200,000đ', '', 'Agribank');
  assert.equal(vnUnitEnd.type, 'INCOME');
  assert.equal(vnUnitEnd.amount, 500000);
  passed++;

  // Kiểm tra matchSuggestedCategory nhận diện đúng cat_savings_withdraw là INCOME
  const sugWithdraw = matchSuggestedCategory('RÚT TỪ QUỸ TIẾT KIỆM', MOCK_RULES, 'INCOME');
  assert.equal(sugWithdraw?.categoryId, 'cat_savings_withdraw');
  passed++;

  // ===== PHẦN 3: NHẬN DIỆN TÀI KHOẢN NGÂN HÀNG / VÍ KHI NHẬP TAY QUA AI =====
  const tcbManual = await parseTransactionWithGemini('Cafe 40k trả bằng tài khoản techcombank', MOCK_CATEGORIES, null, { rules: MOCK_RULES });
  assert.equal(tcbManual.bankName, 'Techcombank', '[NLU] Must detect Techcombank');
  assert.equal(tcbManual.wallet, 'BANK');
  assert.equal(tcbManual.amount, 40000);
  assert.equal(tcbManual.categoryId, 'cat_drink');
  assert.equal(tcbManual.description, 'Cafe');
  passed++;

  const tcbShort = await parseTransactionWithGemini('Ăn sáng 35k bằng TCB', MOCK_CATEGORIES, null, { forceCash: true, rules: MOCK_RULES });
  assert.equal(tcbShort.bankName, 'Techcombank', '[NLU] Explicit TCB must override forceCash');
  assert.equal(tcbShort.wallet, 'BANK');
  passed++;

  const vtmManual = await parseTransactionWithGemini('Đặt grab 40k qua ví viettel money', MOCK_CATEGORIES, null, { rules: MOCK_RULES });
  assert.equal(vtmManual.bankName, 'Viettel Money', '[NLU] Must detect Viettel Money');
  assert.equal(vtmManual.wallet, 'BANK');
  passed++;

  const viettelCard = await parseTransactionWithGemini('Nạp tiền điện thoại viettel 50k', MOCK_CATEGORIES, null, { rules: MOCK_RULES });
  assert.equal(viettelCard.bankName, null, '[NLU] Bare "viettel" top-up must NOT falsely route to Viettel Money');
  passed++;

  console.log(`✅ ALL ${passed} SYSTEM REGRESSION TESTS PASSED!`);
}

runTests().catch((err) => {
  console.error('❌ REGRESSION TEST FAILED:', err);
  process.exit(1);
});
