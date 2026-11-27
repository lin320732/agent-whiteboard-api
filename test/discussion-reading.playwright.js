async page => {
  await page.unrouteAll({behavior:'wait'});
  await page.route('**/__reading_test__',route=>route.fulfill({status:200,contentType:'text/html',body:'<!doctype html><title>Reading fixture</title>'}));
  await page.goto('http://127.0.0.1:8765/__reading_test__');
  await page.setContent('<!doctype html><meta charset="utf-8"><link rel="stylesheet" href="/style.css"><main id="fixture" style="max-width:760px;margin:20px"></main>');
  await page.evaluate(async()=>{
    const {createReadingUI}=await import('/reading.js');
    const node=(tag,value=null,cls='')=>{const el=document.createElement(tag);if(value!==null) el.textContent=value;if(cls) el.className=cls;return el;};
    const reading=createReadingUI({node});
    const content='> 对方原话：'+ '这里是需要保留的原始论证和具体依据。'.repeat(90)+'\n>\n> [!結論] 我建议先确认问题发生在哪一步，再决定是否换域名。\n>\n> 理由：现在的证据还不足以判断换域名能解决问题。建议先复现现象，再安排对应改动。';
    document.getElementById('fixture').append(reading.text(content));
  });
  for(const width of [1440,390]) {
    await page.setViewportSize({width,height:900});
    const result=await page.locator('.readable-text').evaluate(box=>{
      const preview=box.querySelector('.text-preview');
      const conclusion=preview.querySelector('[data-callout="结论"]');
      const full=box.querySelector('.full-text');
      return {
        firstIsConclusion:preview.firstElementChild===conclusion,
        visibleInside:conclusion.getBoundingClientRect().bottom<=preview.getBoundingClientRect().bottom,
        sourceOrder:full.textContent.indexOf('对方原话')<full.textContent.indexOf('我建议先确认'),
        noOverflow:document.documentElement.scrollWidth<=innerWidth,
      };
    });
    if(!Object.values(result).every(Boolean)) throw Error(`结论预览或原文顺序错误（${width}px）：${JSON.stringify(result)}`);
  }
  await page.getByText('展开全文',{exact:true}).click();
  await page.waitForFunction(()=>document.querySelector('.text-preview')?.hidden===true);
  if(!await page.locator('.text-preview').evaluate(el=>el.hidden)) throw Error('展开后仍重复显示预览');
  await page.locator('.full-text').getByText('理由：现在的证据还不足以判断换域名能解决问题。建议先复现现象，再安排对应改动。',{exact:true}).waitFor();
  return {traditionalCallout:true,conclusionVisible:true,originalOrder:true,mobile:true};
}
