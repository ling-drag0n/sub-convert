import React from "react";
import { summarizePromotion } from "../../lib/promotion-summary.mjs";
import { promotionForJob } from "../model/jobs.mjs";
import "../promotion.css";

export function PromotionResult({ job, checking = false }) {
  const summary = summarizePromotion(promotionForJob(job), checking);
  if (!summary) return null;
  const { status, label, names, remaining, title } = summary;

  return (
    <div className="promotion-result" data-promotion-status={status} role="group" aria-label="优惠" title={title}>
      {names.length ? names.map((name, index) => (
        <React.Fragment key={name}>
          {index > 0 && <span aria-hidden="true">·</span>}
          <span className="promotion-offer">{name}</span>
        </React.Fragment>
      )) : <span className="promotion-state">{label}</span>}
      {remaining > 0 && <span className="promotion-more">+{remaining}</span>}
    </div>
  );
}
