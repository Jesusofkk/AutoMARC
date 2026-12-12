# AutoMARC

Identifique livros pelo código de barras (ISBN) ou pela capa e gere registros MARC 21 prontos para o catálogo da sua biblioteca.

## O que o AutoMARC faz

- **Lê o ISBN pelo código de barras** na webcam do computador ou pelo celular pareado.
- **Lê a capa do livro** (quando não há código de barras visível) e reconhece título, autor e editora.
- **Consulta catálogos** (Biblioteca Nacional, USP, Pergamum, Library of Congress, Open Library, Google Books, CBL/BrasilAPI) e mescla as informações automaticamente.
- **Gera registros MARC 21** completos, com a procedência de cada campo (de qual base cada dado veio).
- **Exporta** nos formatos `.mrc` (ISO 2709), `.xml` (MARCXML) e `.mrk` (MarcEdit).

## Como instalar

Não é preciso instalar Python, Node ou nada além do próprio programa.

1. Acesse a [página de releases](https://github.com/Jesusofkk/AutoMARC/releases/tag/v1.0.0).
2. Baixe o instalador para Windows:
   - `AutoMARC-0.1.0-x64-setup.exe` (recomendado)
   - ou `AutoMARC-0.1.0-x64-en-US.msi`
3. Execute o instalador e siga as telas.

## Como usar

### 1. Ler um livro
Abra o AutoMARC. Aponte a câmera para o código de barras da capa. O programa detecta o ISBN automaticamente.

Se preferir, digite o ISBN manualmente.

### 2. Usar o celular como leitor (opcional)
No desktop, clique em "Parear celular". Aparecerá um QR Code e um código de sessão.

No celular:
1. Abra a página do AutoMARC para celular (link mostrado no desktop).
2. Aponte a câmera para o QR Code ou digite o código da sessão.
3. Leia o código de barras ou tire foto da capa.
4. O resultado aparece no computador.

### 3. Revisar e salvar
O AutoMARC mostra o registro MARC 21 com cada campo e de qual base cada informação veio. Você pode trocar um campo por uma alternativa de outra base, adicionar a um lote e exportar em `.mrc`, `.xml` ou `.mrk`.

## Segurança

O programa roda localmente no seu computador. A comunicação acontece apenas internamente (endereço local `127.0.0.1`), não saindo da sua máquina. Chaves de serviços externos ficam guardadas no cofre de credenciais do Windows.

## Pré-requisitos

- Windows 10 ou 11.
- Câmera (para leitura de código de barras e capa).
- Conexão com internet para consultar os catálogos.

---

AutoMARC — código aberto. Mais detalhes técnicos no repositório: github.com/Jesusofkk/AutoMARC

## Esse projeto inteiro é vibecodado então não se surpreenda se tudo quebrar eventualmente
