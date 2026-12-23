/**
 * One-time code input rules shared by the sign-in, incoming-migration and
 * recovery forms. Both functions ship to the browser as compiled source, so
 * they must stay self-contained and `pasteOtpInput` may only call
 * `filterOtpInput` by that name.
 */

/**
 * Keeps the characters a code may contain under `charset` (`numeric` keeps
 * digits; `alphanumeric` keeps ASCII letters and digits, upper-cased) and
 * stops at `length` characters.
 */
export function filterOtpInput(
  value: string,
  charset: string,
  length: number,
): string {
  const kept =
    charset === "alphanumeric"
      ? value.replace(/[^A-Za-z0-9]/g, "").toUpperCase()
      : value.replace(/[^0-9]/g, "");
  return kept.slice(0, length);
}

/**
 * Applies pasted text to the field. A paste that supplies a complete code
 * replaces whatever was typed, so pasting over a half-typed code works; any
 * shorter paste is inserted at the selection. Characters the policy does not
 * allow are dropped, so `1-2 3a` becomes `123` for a numeric code.
 */
export function pasteOtpInput(
  current: string,
  selectionStart: number,
  selectionEnd: number,
  pasted: string,
  charset: string,
  length: number,
): { value: string; caret: number } {
  const incoming = filterOtpInput(pasted, charset, length);
  if (incoming.length === length)
    return { value: incoming, caret: incoming.length };
  const before = current.slice(0, selectionStart);
  const after = current.slice(selectionEnd);
  const value = filterOtpInput(before + incoming + after, charset, length);
  return {
    value,
    caret: Math.min(
      filterOtpInput(before + incoming, charset, length).length,
      value.length,
    ),
  };
}

/**
 * Progressive enhancement for the inputs carrying `data-otp-length` and
 * `data-otp-charset`; the page that renders them appends this script under its
 * script nonce. A paste is announced as an `input` event, as the browser's own paste
 * would be, for the page's other scripts. Without it the native `maxlength`, `pattern` and `inputmode` still apply and the server
 * ignores case.
 */
export function otpInputScript(): string {
  return `(function(){
${filterOtpInput.toString()}
${pasteOtpInput.toString()}
var inputs=document.querySelectorAll('input[data-otp-length]');
Array.prototype.forEach.call(inputs,function(input){
var length=Number(input.getAttribute('data-otp-length'));
var charset=input.getAttribute('data-otp-charset')||'numeric';
if(!(length>0))return;
input.addEventListener('input',function(){
var next=filterOtpInput(input.value,charset,length);
if(next!==input.value)input.value=next;
});
input.addEventListener('paste',function(event){
var data=event.clipboardData;
if(!data)return;
event.preventDefault();
var start=input.selectionStart;
var end=input.selectionEnd;
var result=pasteOtpInput(input.value,start===null?input.value.length:start,end===null?input.value.length:end,data.getData('text'),charset,length);
input.value=result.value;
input.setSelectionRange(result.caret,result.caret);
input.dispatchEvent(new Event('input',{bubbles:true}));
});
});
})();`;
}
