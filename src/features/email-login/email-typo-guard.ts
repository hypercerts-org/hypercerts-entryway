/**
 * Suggests a corrected address when its domain is exactly one edit away from a
 * common mail provider. Exact provider domains and less certain matches return
 * `null`; the local part is kept as typed.
 *
 * The browser enhancement ships this function's compiled source, so it must
 * stay self-contained: no module-level values, imports or types that need a
 * runtime.
 */
export function suggestEmailAddress(email: string): string | null {
  const providers = [
    "gmail.com",
    "hotmail.com",
    "outlook.com",
    "yahoo.com",
    "icloud.com",
  ];
  // Optimal string alignment: insertion, deletion, substitution and one
  // adjacent transposition each cost one edit, so `gmial.com` is distance 1.
  const distance = (left: string, right: string): number => {
    const width = right.length + 1;
    const cells: number[] = [];
    const cell = (row: number, column: number): number =>
      cells[row * width + column] ?? 0;
    for (let row = 0; row <= left.length; row += 1) {
      for (let column = 0; column <= right.length; column += 1) {
        let best: number;
        if (row === 0) best = column;
        else if (column === 0) best = row;
        else {
          best = Math.min(
            cell(row - 1, column) + 1,
            cell(row, column - 1) + 1,
            cell(row - 1, column - 1) +
              (left.charAt(row - 1) === right.charAt(column - 1) ? 0 : 1),
          );
          if (
            row > 1 &&
            column > 1 &&
            left.charAt(row - 1) === right.charAt(column - 2) &&
            left.charAt(row - 2) === right.charAt(column - 1)
          )
            best = Math.min(best, cell(row - 2, column - 2) + 1);
        }
        cells[row * width + column] = best;
      }
    }
    return cell(left.length, right.length);
  };

  const trimmed = email.trim();
  const at = trimmed.indexOf("@");
  if (at <= 0 || at !== trimmed.lastIndexOf("@") || at === trimmed.length - 1)
    return null;
  const domain = trimmed.slice(at + 1).toLowerCase();
  if (providers.includes(domain)) return null;
  const suggestion = providers.find(
    (provider) => distance(domain, provider) === 1,
  );
  return suggestion ? `${trimmed.slice(0, at)}@${suggestion}` : null;
}

/**
 * Progressive enhancement for the email form; the login page appends it under
 * its script nonce. Without it the form submits as typed. With it, a
 * suggestion blocks submission (the button stays enabled; submitting moves focus to
 * the banner) until the person accepts the corrected address
 * or dismisses it to keep what they typed; nothing is ever corrected silently.
 */
export function emailTypoGuardScript(): string {
  return `(function(){
var suggest=${suggestEmailAddress.toString()};
var banner=document.querySelector('[data-email-typo="banner"]');
if(!banner)return;
var form=banner.closest('form');
var input=form&&form.elements.namedItem('email');
var text=banner.querySelector('[data-email-typo="suggestion"]');
var accept=banner.querySelector('[data-email-typo="accept"]');
var dismiss=banner.querySelector('[data-email-typo="dismiss"]');
if(!input||!text||!accept||!dismiss)return;
var current='';
var dismissed=null;
function same(value){return value.trim().toLowerCase();}
function refresh(){
var value=input.value;
var next=dismissed!==null&&same(value)===dismissed?null:suggest(value);
current=next||'';
text.textContent=current;
banner.hidden=!next;
}
input.addEventListener('input',refresh);
accept.addEventListener('click',function(){
input.value=current;
dismissed=null;
refresh();
input.focus();
});
dismiss.addEventListener('click',function(){
dismissed=same(input.value);
refresh();
input.focus();
});
form.addEventListener('submit',function(event){
refresh();
if(current){event.preventDefault();accept.focus();}
},true);
refresh();
})();`;
}
