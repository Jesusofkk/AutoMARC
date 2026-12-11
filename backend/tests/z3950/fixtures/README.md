# Registros da Biblioteca Universitária da UFSC

Os registros completos vêm do [dump bibliográfico ISO 2709 publicado pela BU/UFSC](https://decti.bu.ufsc.br/catalogacao/dados-abertos/).
O [arquivo original](https://codigos.ufsc.br/bu/prepare-marc-for-publishing/-/raw/main/bib/tar/all-edited-records.mrc.tar.xz)
fornece esses dois registros em UTF-8.

| Arquivo | Campo 001 | Título | Conversão para o teste |
|---|---|---|---|
| `ufsc_marc8.mrc` | 4474 | A lógica das provas em matéria criminal | MARC-8, com diacríticos ANSEL antes do caractere-base |
| `ufsc_latin1.mrc` | 22484 | Introdução à administração | ISO-8859-1 |

A conversão preserva os campos bibliográficos e recalcula os comprimentos e
deslocamentos em bytes do cabeçalho e do diretório. A posição 9 do Leader recebe
um espaço nas duas amostras, indicando a necessidade de decodificação legada.
