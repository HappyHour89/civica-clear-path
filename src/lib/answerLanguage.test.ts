import { describe, expect, it } from "vitest";
import { answerText, isInLanguage } from "./answerLanguage";

const english = "This ordinance requires landlords to tell tenants in writing whether the deposit is insured before the lease is signed, and it sets a fine for anyone who does not.";

describe("answer language check", () => {
  it("recognizes each supported language and rejects English in its place", () => {
    const samples: [Parameters<typeof isInLanguage>[1], string][] = [
      ["ko", "이 조례는 임대인이 계약 전에 보증보험 가입 여부를 임차인에게 서면으로 알리도록 하고, 이를 어기면 과태료를 부과합니다."],
      ["zh-Hans", "这项条例要求房东在签约前以书面形式告知租户押金是否有保险，违反者将被处以罚款。房东必须提前说明。"],
      ["zh-Hant", "這項條例要求房東在簽約前以書面形式告知租戶押金是否有保險，違反者將被處以罰款。房東必須提前說明。"],
      ["vi", "Quy định này yêu cầu chủ nhà phải thông báo bằng văn bản cho người thuê về việc tiền cọc có được bảo hiểm hay không trước khi ký hợp đồng."],
      ["es", "Esta ordenanza exige que los propietarios informen por escrito a los inquilinos si el depósito está asegurado antes de firmar el contrato, y fija una multa."],
      ["tl", "Inaatasan ng ordinansang ito ang mga may-ari na sabihin nang nakasulat sa mga nangungupahan kung may insurance ang deposito bago pumirma sa kontrata."],
    ];
    for (const [language, text] of samples) {
      expect(isInLanguage(text, language), language).toBe(true);
      expect(isInLanguage(english, language), `English as ${language}`).toBe(false);
    }
  });

  it("never blocks English answers or very short ones", () => {
    expect(isInLanguage(english, "en")).toBe(true);
    expect(isInLanguage("Out of scope.", "ko")).toBe(true);
  });

  it("ignores links, quotes and source titles, which may be in any language", () => {
    const text = answerText({
      summary: "이 조례는 임대인의 의무를 강화합니다.",
      sources: [{ title: "Housing Protection Ordinance — City of Seoul official notice and full text" }],
      watch_outs: [{ quote: "The landlord shall notify the tenant in writing", meaning: "임대인은 서면으로 알려야 합니다." }],
      url: "https://example.gov/long-english-path",
    });
    expect(text).not.toContain("Housing Protection");
    expect(text).not.toContain("landlord shall");
    expect(text).toContain("서면으로");
  });
});
