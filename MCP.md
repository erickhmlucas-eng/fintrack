# FinTrack MCP

Deixa o Claude (conversa de consultoria) ler seus números e lançar no app, **só depois do seu "pode lançar"**.

## O que ele faz
| Ferramenta | Para quê |
|---|---|
| `fintrack_cadastros` | contas, cartões (fechamento, vencimento, limite) e categorias |
| `fintrack_resumo` | saldo por conta, entradas, saídas, faturas, reservas, dívidas |
| `fintrack_extrato` | lançamentos de um mês |
| `fintrack_lancar_gasto` | débito, Pix, dinheiro, boleto |
| `fintrack_lancar_credito` | compra no cartão, com parcelas; cai na fatura certa |
| `fintrack_lancar_entrada` | salário, freela, reembolso |
| `fintrack_transferir` | entre suas contas |
| `fintrack_editar_lancamento` | muda valor, data, categoria, conta, forma ou fatura de um lançamento (id vem do extrato) |
| `fintrack_apagar_lancamento` | apaga um lançamento (ou todas as parcelas de uma compra parcelada) |
| `fintrack_a_pagar` | o que está a pagar e o que já foi pago no mês (faturas, fixas, parcelas de dívida) |
| `fintrack_marcar_pago` | marca como paga (ou desfaz) uma fatura, uma fixa ou uma parcela de dívida, como a aba A pagar |
| `fintrack_assinaturas` | lista as assinaturas recorrentes no cartão (Apple, Prime, Spotify...) |
| `fintrack_criar_assinatura` | cria uma assinatura: a cobrança entra sozinha todo mês na fatura certa |
| `fintrack_editar_assinatura` | muda valor, dia, categoria, nome, ou pausa/reativa |
| `fintrack_apagar_assinatura` | apaga a assinatura e as cobranças futuras de faturas ainda não pagas |
| `fintrack_fixas` | lista as despesas fixas do mês (valor, dia, categoria, se está paga) |
| `fintrack_criar_fixa` | cadastra uma fixa no mês e nos meses seguintes já criados |
| `fintrack_editar_fixa` | muda valor, dia, categoria, nome ou recorrência; vale para os meses seguintes ainda não pagos |
| `fintrack_apagar_fixa` | tira a fixa do mês e dos seguintes não pagos (fixa paga: desfaça o pagamento antes) |
| `fintrack_reservas` | saldo e meta das reservas (emergência e pessoal) e os lançamentos de reserva do mês |
| `fintrack_guardar_reserva` | aporte (sai da conta) ou retirada (volta para a conta) numa reserva; reservas: emergência, pessoal ou "outro" (Outro investimento, caixinha à parte) |
| `fintrack_apagar_reserva` | apaga um lançamento de reserva (id vem de `fintrack_reservas`) |

**Assinaturas recorrentes** (também em Config → Assinaturas no cartão, no app): cada assinatura gera, para cada mês de fatura (da primeira até 3 meses à frente), uma compra no crédito com o dia certo pelo fechamento do cartão. Mudar o valor só afeta cobranças futuras de faturas não pagas. Apagar uma única cobrança não recria; faturas já pagas não ganham cobrança retroativa.

**Reservas:** aporte tira o valor da conta escolhida e retirada devolve, como no app (aba Reservas). Rendimento e correção de saldo continuam só no app.

**Fixas:** meses novos copiam as fixas do mês anterior sozinhos, então editar a fixa de dezembro já vale para janeiro em diante. Meses já pagos nunca são alterados.

Marcar como pago segue as regras do app: a fatura vence na data do cartão, a fixa vira um gasto ligado a ela e a parcela de dívida soma no progresso do financiamento. Dívida que está no cartão não se marca (marque a fatura).

Editar e apagar mostram o antes/depois e exigem confirmação. Parcela de dívida no cartão e antecipação não são alteradas por aqui (use a aba Dívidas). Apagar um pagamento de fixa ou de dívida reabre a fixa/parcela, como no app.

Toda ferramenta de escrita exige `confirmado=true`, e o Claude só manda isso depois de mostrar a tabelinha e você confirmar. Lançamentos idênticos são barrados (`forcar=true` libera).

## Instalar (uma vez)
1. **Vercel → Settings → Environment Variables** (Production), crie:
   - `MCP_SECRET`: texto aleatório com 32+ caracteres (ex.: `openssl rand -hex 24`).
   - `SUPABASE_URL`: a mesma URL do app.
   - `SUPABASE_SERVICE_ROLE_KEY`: Supabase → Project Settings → API → `service_role`. **Segredo: só na Vercel, nunca no código nem no chat.**
   - `FINTRACK_USER_ID`: Supabase → Authentication → Users → o seu `id` (uuid).
2. Faça o deploy (merge do branch). A URL do MCP fica: `https://SEU-APP.vercel.app/api/mcp?k=SEU_MCP_SECRET`
3. **claude.ai/customize/connectors → adicionar conector personalizado**, colando essa URL.
4. Abra uma conversa nova (o conector só é lido no início da sessão).

## Segurança
- A URL com `?k=` é a senha do MCP: quem tiver a URL consegue ler e lançar. Não compartilhe; para trocar, mude `MCP_SECRET` na Vercel e atualize o conector.
- O segredo na URL pode aparecer em logs da Vercel e no histórico do navegador. O conector do claude.ai não envia cabeçalho fixo, então ele precisa da URL. Para qualquer outro cliente (testes, scripts), use `Authorization: Bearer <segredo>`, que o servidor também aceita e não deixa rastro na URL. Se achar que vazou, troque o `MCP_SECRET`.
- A chave `service_role` ignora o RLS do Supabase. O código só mexe no usuário de `FINTRACK_USER_ID`.
- Confira que o RLS está ligado em `user_data` (Supabase → Authentication → Policies), porque o repositório é público e a chave `publishable` está nele.

## Convivência com o app
O app salva o bloco inteiro; o MCP só salva se o bloco não mudou desde a leitura (checagem por `updated_at`, com nova tentativa). No app, ao voltar para a aba ele recarrega os dados do servidor (se não houver salvamento em andamento).

## Teste local
`npm install && node scripts/test-mcp.mjs`
