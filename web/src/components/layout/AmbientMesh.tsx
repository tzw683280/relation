/** 低饱和弥散底光与极细颗粒。减少动效时静止，系统减少透明度时由 CSS 隐藏。 */
export function AmbientMesh() {
  return (
    <>
      <div className="ambient-mesh" aria-hidden="true">
        <span className="ambient-blob ambient-blob-mist" />
        <span className="ambient-blob ambient-blob-apricot" />
        <span className="ambient-blob ambient-blob-sage" />
        <span className="ambient-blob ambient-blob-mist-soft" />
      </div>
      <div className="ambient-noise" aria-hidden="true" />
    </>
  )
}
