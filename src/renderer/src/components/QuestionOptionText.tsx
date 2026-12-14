// Shared question-row content. The enclosing button/checkbox keeps its existing answer path.
export default function QuestionOptionText({ label, originalLabel, description, recommended, why }: { label: string; originalLabel?: string; description?: string; recommended: boolean; why?: string }) {
  // Older/fallback cards already have a clipped display label. Read the retained original
  // in that case; the enclosing control still sends exactly the same option index.
  const fullLabel = label.endsWith('…') && originalLabel && originalLabel.length > label.length ? originalLabel : label
  return (
    <span className="ask-option-content">
      <span className="ask-option-heading">
        <span className="ask-option-label">{fullLabel}</span>
        {recommended && <span className="rec-badge">Recommended</span>}
      </span>
      {description && <span className="ask-option-why">{description}</span>}
      {recommended && why && <span className="ask-option-why">{why}</span>}
    </span>
  )
}
