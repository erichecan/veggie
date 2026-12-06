export interface ImageImportInput { row: number; productNo: string; name: string; url: string; externalId?: string }
export interface ImageImportResult extends ImageImportInput { productId?: string; productName?: string; existing?: boolean; retryable?: boolean; status:'ready'|'skipped'|'error'|'done'; message?: string }
export function parseImageImportTable(table: string[][]): ImageImportInput[] {
  const headers=(table[0]??[]).map(v=>v.replace(/^\uFEFF/,'').trim().toLowerCase().replace(/[ _-]/g,''))
  const productNo=headers.findIndex(v=>['productno','productnumber','商品编号','产品编号'].includes(v))
  const legacyId=headers.findIndex(v=>['externalid','id','外部id','外部编号'].includes(v))
  const name=headers.findIndex(v=>['name','productname','名称','商品名称'].includes(v))
  const image=headers.findIndex(v=>['image','imageurl','图片','图片链接','图片url'].includes(v))
  const id=productNo>=0?productNo:legacyId
  if(id<0||image<0) throw new Error('表格必须包含 Product No 和 Image 列（Name 可选）')
  return table.slice(1).map((r,i)=>({row:i+2,productNo:(r[id]??'').trim(),name:name<0?'':(r[name]??'').trim(),url:(r[image]??'').trim(),...(productNo<0?{externalId:(r[id]??'').trim()}:{})})).filter(r=>r.productNo||r.name||r.url)
}
