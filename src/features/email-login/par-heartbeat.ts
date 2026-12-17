// The code page's heartbeat. It polls the flow's ping URL (the data-ping-url of
// the [data-par-heartbeat] element) while the tab is visible. When the sign-in
// can no longer finish it hides the code-sending forms ([data-par-live]), puts
// the message in the alert region and reveals the "Start over" form. Only the
// two terminal reasons end the sign-in; a network error or a transient answer
// keeps polling, because the next ping may succeed. The alert region is empty
// until then, so assistive technology announces the inserted text.
// Dependency-free: it needs no more than the nonce its page gives it.
const HEARTBEAT = `(function(){
var root=document.querySelector("[data-par-heartbeat]");
if(!root||!window.fetch)return;
var url=root.getAttribute("data-ping-url");
var message=document.getElementById("par-expired-message");
var exit=document.getElementById("par-expired-form");
var busy=false,done=false,timer;
function expire(){
done=true;clearInterval(timer);
document.querySelectorAll("[data-par-live]").forEach(function(el){el.hidden=true});
if(message)message.textContent="Your sign-in session expired. Start over to return to your app.";
if(exit)exit.hidden=false;
}
function ping(){
if(done||busy||document.hidden)return;
busy=true;
fetch(url,{credentials:"same-origin",cache:"no-store",headers:{Accept:"application/json"}})
.then(function(r){return r.json()})
.then(function(b){if(b&&b.ok===false&&(b.reason==="par_expired"||b.reason==="flow_expired"))expire()})
.catch(function(){})
.then(function(){busy=false});
}
timer=setInterval(ping,60000);
document.addEventListener("visibilitychange",ping);
})();`;

export const parHeartbeatScript = (nonce: string): string =>
  `<script nonce="${nonce}">${HEARTBEAT}</script>`;
