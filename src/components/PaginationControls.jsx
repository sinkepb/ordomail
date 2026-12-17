// Contrôles de pagination génériques pour les listes du backoffice admin
// (22/09/2026, demande titulaire : tous les affichages doivent passer en
// pagination au-delà de 10 éléments) — un seul composant partagé plutôt que
// de dupliquer le même bloc bouton/compteur dans chaque écran admin.
//
// pageSize/onPageSizeChange optionnels (17/12/2026, demande titulaire : taille
// de page réglable 10/20/30 sur les tableaux du backoffice rappels) — un
// sélecteur n'apparaît que si ces deux props sont fournies, les écrans qui ne
// les passent pas gardent leur taille fixe habituelle.
function PaginationControls({ page, setPage, pageCount, totalCount, itemLabel = "élément", pageSize, onPageSizeChange, pageSizeOptions = [10, 20, 30] }) {
  if (pageCount <= 1 && !onPageSizeChange) return null;
  return (
    <div style={{display:"flex",alignItems:"center",justifyContent:"center",gap:12,marginTop:20,flexWrap:"wrap"}}>
      {pageCount > 1 && (
        <>
          <button onClick={()=>setPage(p=>Math.max(1,p-1))} disabled={page<=1}
            style={{padding:"6px 14px",border:"1px solid #334155",borderRadius:8,background:"#1e293b",color:page<=1?"#475569":"#e2e8f0",fontSize:12,cursor:page<=1?"default":"pointer",fontFamily:"inherit"}}>
            ← Précédent
          </button>
          <span style={{fontSize:12,color:"#94a3b8"}}>Page {page} / {pageCount} · {totalCount} {itemLabel}{totalCount>1?"s":""}</span>
          <button onClick={()=>setPage(p=>Math.min(pageCount,p+1))} disabled={page>=pageCount}
            style={{padding:"6px 14px",border:"1px solid #334155",borderRadius:8,background:"#1e293b",color:page>=pageCount?"#475569":"#e2e8f0",fontSize:12,cursor:page>=pageCount?"default":"pointer",fontFamily:"inherit"}}>
            Suivant →
          </button>
        </>
      )}
      {onPageSizeChange && (
        <label style={{display:"flex",alignItems:"center",gap:6,fontSize:12,color:"#94a3b8"}}>
          Lignes par page
          <select value={pageSize} onChange={(e)=>onPageSizeChange(Number(e.target.value))}
            style={{padding:"4px 8px",border:"1px solid #334155",borderRadius:6,background:"#1e293b",color:"#e2e8f0",fontSize:12,fontFamily:"inherit"}}>
            {pageSizeOptions.map(n => <option key={n} value={n}>{n}</option>)}
          </select>
        </label>
      )}
    </div>
  );
}

export { PaginationControls };
export default PaginationControls;
