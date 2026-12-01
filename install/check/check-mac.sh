# Standalone compatibility check. Generated file: do not edit.
# Only reads system information and installs nothing.
# Run: /bin/bash <path to this file>
# Compatible with the system bash 3.2 on a clean Mac.
R_ciRunner_requiresRunnerEnvironment='github-hosted'
R_ciRunner_softens='windows-version memory disk'
R_ciRunner_variable='CAMPAIGN_BOARD_CI_RUNNER'
R_claude_minVersion='2.1.0'
R_claude_requiredSubscriptionType='max'
R_mac_chips='arm64 x86_64'
R_mac_minFreeDiskGB='15'
R_mac_minVersion='13.5'
R_memory_minGB='8'
R_memory_recommendedGB='16'
R_memory_toleranceGB='0.5'
R_schema='1'
R_windows_architectures='x64'
R_windows_minBuild='22000'
R_windows_minFreeDiskGB='25'
M_check_ci_suffix=' (מחשב בדיקה אוטומטי, לא חוסם)'
M_check_nothing_installed='הבדיקה רק קוראת נתונים מהמחשב. היא לא מתקינה ולא משנה כלום.'
M_check_platform_mac='סוג המחשב מתאים לבדיקה'
M_check_platform_windows='סוג המחשב מתאים לבדיקה'
M_check_root='הבדיקה רצה בהרשאות מנהל מלאות. צריך להריץ אותה כמשתמש הרגיל שלך.'
M_check_title='בדיקת התאמה לבורד הקמפיינים'
M_check_wrong_platform_mac='הקובץ הזה מיועד למק. במחשב Windows צריך את המשפט של Windows.'
M_check_wrong_platform_windows='הקובץ הזה מיועד ל-Windows. במק צריך את המשפט של המק.'
M_claude_missing='לא מצאתי את Claude Code בשורת הפקודה. ההתקנה תטפל בזה'
M_claude_ok='Claude Code {version}: מותקן'
M_claude_old='Claude Code {version}: ישן מדי. צריך לעדכן לגרסה {min} או חדשה יותר'
M_claude_unknown='לא הצלחתי לקרוא את הגרסה של Claude Code'
M_disk_fail='מקום פנוי {gb} GB: מעט מדי. צריך לפחות {min} GB פנויים'
M_disk_ok='מקום פנוי {gb} GB: מספיק'
M_disk_unknown='לא הצלחתי לבדוק כמה מקום פנוי יש'
M_mac_chip_apple='מעבד Apple: מתאים'
M_mac_chip_intel='מעבד Intel: מתאים'
M_mac_chip_unknown='לא הצלחתי לזהות את סוג המעבד'
M_mac_version_fail='גרסת macOS {version}: ישנה מדי. צריך macOS {min} או חדשה יותר'
M_mac_version_ok='גרסת macOS {version}: מתאימה'
M_mac_version_unknown='לא הצלחתי לקרוא את גרסת macOS'
M_mark_green='🟢'
M_mark_red='🔴'
M_mark_yellow='🟡'
M_memory_fail='זיכרון {gb} GB: מעט מדי. צריך לפחות {min} GB'
M_memory_ok='זיכרון {gb} GB: מתאים'
M_memory_unknown='לא הצלחתי לקרוא כמה זיכרון יש במחשב'
M_memory_warn='זיכרון {gb} GB: מספיק, אבל מומלץ {recommended} GB. בזמן ריצה כדאי לסגור תוכנות אחרות'
M_net_blocked='האתר {host} חסום או לא זמין מהמחשב הזה, וההתקנה צריכה אותו'
M_net_filtered='יש סינון אינטרנט במחשב (כמו נטפרי). ההתקנה יודעת לעבוד איתו'
M_net_offline='אין חיבור לאינטרנט. צריך חיבור כדי לבדוק ולהתקין'
M_net_ok='חיבור לאינטרנט: כל האתרים שההתקנה צריכה זמינים'
M_net_unknown='לא הצלחתי לבדוק את החיבור לאינטרנט'
M_net_untrusted='יש סינון אינטרנט, אבל האישור של חברת הסינון לא מותקן במחשב, או שהשעון במחשב לא מכוון. צריך לבדוק את השעון ולהתקין את האישור של חברת הסינון, ואז להמשיך'
M_tier_max='מנוי Claude Max: מתאים'
M_tier_not_logged_in='Claude Code לא מחובר לחשבון. ודא שיש לך מנוי Max'
M_tier_other='המנוי שלך ב-Claude הוא {tier}. הבורד צריך מנוי Max'
M_tier_unknown='לא הצלחתי לבדוק את סוג המנוי שלך ב-Claude. ודא שיש לך מנוי Max'
M_verdict_fail='המחשב לא מתאים כרגע, ולכן לא כדאי לפתוח את שיעור ההתקנה. השורות באדום אומרות מה חסר.'
M_verdict_notes='המחשב מתאים לבורד הקמפיינים. כדאי לקרוא את השורות בצהוב.'
M_verdict_ok='המחשב מתאים לבורד הקמפיינים.'
M_win_admin_ok='אפשר לאשר במחשב הזה הרצה כמנהל: מתאים'
M_win_admin_unknown='לא הצלחתי לבדוק אם אפשר לאשר במחשב הזה הרצה כמנהל'
M_win_admin_warn='המשתמש שלך הוא לא מנהל המחשב. בדרך כלל, כדי להתקין את הבורד צריך להיכנס לווינדוס עם משתמש שהוא מנהל המחשב, או לבקש ממי שמנהל את המחשב להפוך את המשתמש שלך למנהל ואז להפעיל מחדש את המחשב. סיסמה של מנהל אחר לא מספיקה'
M_win_arch_arm='המחשב בנוי על מעבד ARM. ב-Windows הבורד עובד רק על מעבד Intel או AMD'
M_win_arch_ok='מעבד Intel או AMD: מתאים'
M_win_arch_unknown='לא הצלחתי לזהות את סוג המעבד'
M_win_managed_locked='המחשב מנוהל על ידי ארגון שמגביל הרצה של תוכנות. במחשב כזה אי אפשר להתקין את הבורד'
M_win_managed_ok='מחשב פרטי: מתאים'
M_win_managed_unknown='לא הצלחתי לבדוק אם ארגון מנהל את המחשב'
M_win_managed_warn='נראה שזה מחשב של עבודה שארגון מנהל. ייתכן שהארגון יחסום את ההתקנה'
M_win_sandbox_user_fail='Claude Code מריץ פקודות כמשתמש אחר במחשב. צריך לכבות את מצב ההגבלה של Claude Code לזמן ההתקנה. אפשר לבקש מ-Claude Code להראות לך איפה מכבים אותו בהגדרות שלו'
M_win_sandbox_user_ok='הפקודות רצות כמשתמש שלך: מתאים'
M_win_sandbox_user_unknown='לא הצלחתי לבדוק אם Claude Code מריץ פקודות כמשתמש שלך'
M_win_version_ok='Windows 11: מתאים'
M_win_version_old='Windows 10 או ישן יותר: הבורד עובד רק על Windows 11'
M_win_version_server='זו גרסת שרת של Windows. הבורד עובד רק על Windows 11 רגיל'
M_win_version_unknown='לא הצלחתי לקרוא את גרסת Windows'
M_win_virt_off='יכולת מובנית של המחשב שהבורד צריך כבויה בהגדרות המחשב. צריך להדליק אותה לפני ההתקנה'
M_win_virt_ok='יכולת מובנית של המחשב שהבורד צריך פעילה: מתאים'
M_win_virt_unknown='לא הצלחתי לבדוק את היכולת המובנית של המחשב שהבורד צריך. ההתקנה תבדוק שוב'
M_win_wsl_blocked='Claude Code לא מאפשר להפעיל את כלי ההרצה של הבורד. צריך לאשר לו את זה לזמן ההתקנה'
M_win_wsl_ok='אפשר להפעיל את כלי ההרצה של הבורד: מתאים'
M_win_wsl_policy='הארגון שמנהל את המחשב חוסם את כלי ההרצה של הבורד. במחשב כזה אי אפשר להתקין את הבורד'
M_win_wsl_unknown='לא הצלחתי לבדוק אם אפשר להפעיל את כלי ההרצה של הבורד'
ENDPOINTS='api.anthropic.com cdn.playwright.dev claude.ai downloads.claude.ai files.pythonhosted.org github.com nodejs.org objects.githubusercontent.com playwright.download.prss.microsoft.com pypi.org raw.githubusercontent.com registry.npmjs.org release-assets.githubusercontent.com storage.googleapis.com'
MOZILLA_ROOTS='018e13f0772532cf809bd1b17281867283fc48c6e13be9c69812854a490c1b05 c151455059ab3ee72c5afa2022120780887c116a
02bdf96e2a45dd9bf18fc7e1dbdf21a0379ba3c9c2610344cfd8d606fec1ed81 375da69a7432c2c2f9c7a6151059b8e4fde5b86d
02ed0eb28c14da45165c566791700d6451d7fb56f0b2ab1d3b8eb070e56edff5 b763e71add8de908a65583a4e06a504165114249
0376ab1d54c5f9803ce4b2e201a0ee7eef7b57b636e8a93c9b8d4860c96f5fa7 9d93c6538b5ecaaf3f9f1e0fe59995bc24f6948f
0552e6f83fdf65e8fa9670e666df28a4e21340b510cbe52566f97c4fb94b2bd1 6790f0d6deb518d546297e5cabf89e08bc649510
06c08d7dafd876971eb1124fe67f847ec0c7a158d3ea53cbe940e2ea9791f4c3 b80791795c06f446fd7b59ca5a2691a7452bf853
08170d1aa36453901a2f959245e347db0c8d37abaabc56b81aa100dc958970db 7f100116373aa428e450f8a4f7ec6b32b6fee98b
0a81ec5a929777f145904af38d5d509f66b5e2c58fcdb531058b0e17f3f0b41b 071fd2e79cdac26ea240b4b07a50105074c4c8bd
0c2cd63df7806fa399ede809116b575bf87989f06518f9808c860503178baf66 0b58e58bc64c1537a440a930a921be47365a56ff
11437cda7bb45e41365f45b39a38986b0de00def348e0c7bb0873633800bc38b 8e0762c050ddc6190600467404f7f3ae7d754d30
125609aa301da0a249b97a8239cb6a34216f44dcac9f3954b14292f2e8c8608f fea1e0701e2a0339525a42be5c91857a18aa4db5
1793927a0614549789adce2f8f34f7f0b66d0f3ae3a3b84d21ec15dbba4fadc7 7571a7194819bc9d9dea4147df94c4487799d379
179fbc148a3dd00fd24ea13458cc43bfa7f59c8182d783a513f6ebec100c8924 3de629489bea07ca21444a26de6eded283d09f59
18ce6cfe7bf14e60b2e347b8dfe868cb31d02ebb3ada271569f50343b46db3a4 abb6dbd7069e37ac3086079170c79cc419b178c0
18f1fc7f205df8adddeb7fe007dd57e3af375a9c4d8d73546bf4f1fed1e18d35 f2c013e082433efbee2f673296355cdbb8cb02d0
193144f431e0fddb740717d4de926a571133884b4360d30e272913cbe660ce41 6f8e628b9343b0e140f6a7c3fdf10fb80f1538a5
1ba5b2aa8c65401a82960118f80bec4f62304d83cec4713a19c39c011ea46db4 b00cf04c30f405580248fd33e552af4b84e36652
22a2c1f7bded704cc1e701b5f408c310880fe956b5de2a4a44f99c873a25a7c8 5bca5ee5ded281aacda82d6451b6d9729b97e64f
242b69742fcb1e5b2abf98898b94572187544e5b4d9911786573621f6a74b82c 72ace43379aa4587f6fdac1d9ed6c72f86d82439
2530cc8e98321502bad96f9b1fba1b099e2d299e0f4548bb914f363bc0d4531f 1d1c650ea8f2257bb491cfe4b1b1e6bd55746c05
2cabeafe37d06ca22aba7391c0033d25982952c453647349763a3ab5ad6ccf69 ae6c05a39313e2a2e7e2d71cd6c7f07fc86753a0
2ce1cb0bf9d2f9e102993fbe215152c3b2dd0cabde1c68e5319b839154dbb7f5 7c0c321fa7d9307fc47d68a362a8a1ceab075b27
2e44102ab58cb85419451c8e19d9acf3662cafbc614b6a53960a30f7d0e2eb41 069a9b1f537df1f5a4c8d3863ea17359b4f74421
2e7bf16cc22485a7bbe2aa8696750761b0ae39be3b2fe9d0cc6d4ef73491425c f960bbd4e3d534f6b8f5068025a773db4669a89e
2ffb7f813bbbb3c89ab4e8162d0f16d71509a830cc9d73c262e5140875d1ad4a e61875ffef60de84a4f546c7de4a55e3323679f5
30d0895a9a448a262091635522d1f52010b5867acae12c78ef958fd4f4389f2f e371e09ed8a742d9db71916b9493ebc3a3d114a3
30fbba2c32238e2a98547af97931e550428b9b3f1c8eeb6633dcfa86c5b27dd3 9839cdbed8b28cf7b2abe1ad24af7b7ca1db1fcf
31ad6648f8104138c738f39ea4320133393e3a18cc02296ef97c2ac9ef6731d0 b3db48a4f9a1c5d8ae3641cc1163696229bc4bc6
3417bb06cc6007da1b961c920b8ab4ce3fad820e4aa30b9acbc4a74ebdcebc65 82d1857330e73504d38e0292fbe5a4d1c421e8cd
349dfa4058c5e263123b398ae795573c4e1313c83fe68f93556cd5e8031b3c7d 804cd6eb74ff4936a3d5d8fcb53ec56af0941d8c
34d8a73ee208d9bcdb0d956520934b4e40e69482596e8b6f73c8426b010a6f48 c1f126baa02dae8581cfd3f12a12bdb80a67fdbc
358df39d764af9e1b766e9c972df352ee15cfac227af6ad1d70e8e4a6edcba02 c8cb997270520cf8e6beb20457292acf4210ed35
371a00dc0533b3721a7eeb40e8419e70799d2b0a0f2c1d80693165f7cec4ad75 51331ced3640af17d325cd6968f2af4e233eb341
3c5f81fea5fab82c64bfa2eaecafcde8e077fc8620a7cae537163df36edbf378 cb0fc6df4243cc3dcbb54823a11a7aa62abb3468
3e9099b5015e8f486c00bcea9d111ee721faba355a89bcf1df69561e3dc6325c 45eba2aff492cb82312d518ba7a7219df36dc80f
3f034bb5704d44b2d08545a02057de93ebf3905fce721acbc730c06ddaee904e 5734f374cf044bd525e6f140b62c4cd92de9a0ad
3f63bb2814be174ec8b6439cf08d6d56f0b7c405883a5648a334424d6b3ec558 9d8561147cc1626f9768e44f3740e1ade00d5637
3f99cc474acfce4dfed58794665e478d1547739f2e780f1bb4ca9b133097d401 c91b538112fe04d516d1aabc9a6fb7a095196eca
40f6af0346a99aa1cd1d555a4e9cce62c7f9634603ee406615833dc8c8d00367 fbef0d869eb0e3dda9b9f121177f3efcf0772b1a
4200f5043ac8590ebb527d209ed1503029fbcbd41ca1b506ec27f15ade7dac69 af4404c2417e4883db4e3902ecec847ae6cec9a4
4348a0e9444c78cb265e058d5e8944b4d84f9662bd26db257f8934a443c70161 03de503556d14cbb66f0a3e21b1bc397b23dd155
43df5774b03e7fef5fe40d931a7bedf1bb2e6b42738c4e6d3841103d3aa7f339 6a72267ad01eef7de73b6951d46c8d9f901266ab
44b545aa8a25e65a73ca15dc27fc36d24c1cb9953a066539b11582dc487b4833 b4220b829924010e9cbbe40efdbffb972093992a
45140b3247eb9cc8c5b4f0d7b53091f73292089e6e5a63e2749dd3aca9198eda 3a9a8507106728b6eff6bd05416e20c194da0fde
46edc3689046d53a453fb3104ab80dcaec658b2660ea1629dd7e867990648716 653fc78a86c63cdd3c545c35f83aed520c4757c8
49e7a442acf0ea6287050054b52564b650e4f49e42e348d6aa38e039e957b1c1 fdda14c49f30de21bd1e4239fcab632349e0f184
4b009c1034494f9ab56bba3ba1d62731fc4d20d8955adcec10a925607261e338 0693a30a5e286937aa611debebfc2d6f23e4f3a0
4fa3126d8d3a11d1c4855a4f807cbad6cf919d3a5a88b03bea2c6372d93c40c9 035cab738187a8ccb0a6d594e2369649ff05992c
4ff460d54b9c86dabfbcfc5712e0400d2bed3fbc4d4fbdaa86e06adcd2a9ad7a 3ae10986d4cf19c29676744976dce035c663639a
513b2cecb810d4cde5dd85391adfc6c2dd60d87bb736d2b521484aa47a0ebef6 0a85a9776505987c4081f80f972c38f10aec3ccf
52f0e1c4e58ec629291b60317f074671b85d7ea80d5b07273463534b32b40234 bbaf7e023dfaa6f13c848eadee3898ecd93232d4
552f7bdcf1a7af9e6ce672017f4f12abf77240c78e761ac203d1d9d20ac89988 ecd7e382d2715d644cdf2e673fe7ba98ae1c0f4f
554153b13d2cf9ddb753bfbe1a4e0ae08d0aa4187058fe60a2b862b2e4b87bcb 01b92fefbf118660f24fd0416eab731fe7d26e49
55903859c8c0c3ebb8759ece4e2557225ff5758bbd38ebd48276601e1bd58097 55a98489d2c132bd18cb6ca6074ec8e79dbe8290
55926084ec963a64b96e2abe01ce0ba86a64fbfebcc7aab5afc155b37fd76066 52d8883ac89f7866ed89f37b387094c9020236d0
568d6905a2c88708a4b3025190edcfedb1974a606a13c6e5290fcb2ae63edab5 9c5f00dfaa01d7302b3888a2b86d4a9cf2119183
574df6931e278039667b720afdc1600fc27eb66dd3092979fb73856487212882 d24ab1517f06f0d1821f4e6e5fab83fc48d4b091
578af4ded0853f4e5998db4aeaf9cbea8d945f60b620a38d1a3c13b2bc7ba8e1 e372cc6e959947b1e6b3614cd1cbabe3bacdde9f
57de0583efd2b26e0361da99da9df4648def7ee8441c3b728afa9bcde0f9b26a 65cdebab351e003e7ed574c01cb473470e1a642f
59769007f7685d0fcd50872f9f95d5755a5b2b457d81f3692b610a98672f0e1b -
5a2fc03f0c83b090bbfa40604b0988446c7636183df9846e17101a447fb8efd6 179dcd1e8bd6392b70d35cd4a0b81fb000fcc561
5c58468d55f58e497e743982d2b50010b6d165374acf83a7d4a32db768c4408e 0876cdcb07ff24f6c5cdedbb90bce284374675f7
5cc3d78e4e1d5e45547a04e6873e64f90cf9536d1ccc2ef800f355c4c5fd70fd e3fe2dfd28d00bb5bab6a2c4bf06aa058c93fb2f
5d56499be4d2e08bcfcad08a3e38723d50503bde706948e42f55603019e528ae ed4419c0d3f0068beea47bbe42e72654c88e3676
62dd0be9b9f50a163ea0f8e75c053b1eca57ea55c8688f647c6881f2c8357b95 5b257b96a465517eb839f3c078665ee83ae7f0ee
657cfe2fa73faa38462571f332a2363a46fce7020951710702cdfbb6eeda3305 82212d66c6d7a0e015ebce4c0977c4609e546e03
69729b8e15a86efc177a57afb7171dfc64add28c2fca8cf1507e34453ccb1470 7c4296aede4b483bfa92f89e8ccf6d8ba9723795
6b328085625318aa50d173c98d8bda09d57e27413d114cf787a0f5d06c030cf6 8d06667424763af389f7bcd6bd477d2fbc105f4b
6b9c08e86eb0f767cfad65cd98b62149e5494a67f5845e7bd1ed019f27b86bd6 350fc836635ee2a3ecf93b6615ce5152e3919a3d
6c61dac3a2def031506be036d2a6fe401994fbd13df9c8d466599274c446ec98 ccfa6793f0b6b8d0a5c01ef353fd8c53df83d796
70a73f7f376b60074248904534b11482d5bf0e698ecc498df52577ebf2e93b9a 9dc067a60c22d926f545aba665521127d845ac63
73c176434f1bc6d5adf45b0e76e727287c8de57616c1e6e6141a2b2cbc7d8e4c 6890e467a4a65380c78666a4f1f74b43fb84bd6d
7431e5f4c3c1ce4690774f0b61e05440883ba9a01ed00ba6abd7806ed3b118cf b13ec36903f8bf4701d498261a0802ef63642bc3
77b82cd8644c4305f7acc5cb156b45675004033d51c60c6202a8e0c33467d3a0 e0aa3f258d9f445cc13ae82eae774c843e670cf4
7bb647a62aeeac88bf257aa522d01ffea395e0ab45c73f93f65654ec38f25a06 5673586495f9921ab0122a046279a14015882149
7d05ebb682339f8c9451ee094eebfefa7953a114edb2f44949452fab7d2fc185 cec34ab99955f2b8db60bfa97ebd56b59736a7d6
7e37cb8b4c47090cab36551ba6f45db840680fba166a952db100717f43053fc2 cbd0bda9e1980551a14d37a28379ce8d1d2ae484
81a9088ea59fb364c548a6f85559099b6f0405efbf18e5324ec9f457ba00112f 744999d1ffb47a684575c37eb4dcccce3933da08
8560f91c3624daba9570b5fea0dbe36ff11a8323be9486854fb3f34a5571198d 488714ace3c39e90603ad7ca89eed3ad8cb45066
85666a562ee0be5ce925c1d8890a6f76a87ec16d4d7d5f29ea7419cf20123b69 dd040907a2f57a7d5253129295ee3880250da659
85a0dd7dd720adb7ff05f83d542b209dc7ff4528f7d677b18389fea5e5c49e86 1a8462bc484c332504d4eed0f603c41946d1946b
86a1ecba089c4a8d3bbe2734c612ba341d813e043cf9e8a862cd5c57a36bbe6b 7c5d028413d4cc8a9b81ce171c2e291e9c486342
88ef81de202eb018452e43f864725cea5fbd1fc2d9d205730709c5d8b8690f46 c617d0bca8ea0243f21b06995d2b9020b9d79ce4
88f438dcf8ffd1fa8f429115ffe5f82ae1e06e0c70c375faad717b34a49e7265 d29f88dfa1cd2cbdecf53b0101933327b2eb604b
8a71de6559336f426c26e53880d00d88a18da4c6a91f0dcb6194e206c5c96387 54627063f1758443588ed11620b1c6ac1abcf689
8a866fd1b276b57e578e921c65828a2bed58e9f2f288054134b7f1f4bfc9cc74 a397d6f35ea210e1ab459f3c17643cee01709ccc
8d25cd97229dbf70356bda4eb3cc734031e24cf00fafcfd32dc76eb5841c7ea8 bbffca8e239f4f99cadbe268a6a51527171ed90e
8e8221b2e7d4007836a1672f0dcc299c33bc07d316f132fa1a206d587150f1ce aafc91101b87915f16b9bf4f4b915e001cb13280
8ecde6884f3d87b1125ba31ac3fcb13d7016de7f57cc904fe1cb97c6ae98196e 8418cc8534ecbc0c94942e08599cc7b2104e0a08
8faf7d2e2cb4709bb8e0b33666bf75a5dd45b5de480f8ea8d4bfe6bebc17f2ed fb2e37eee3847a272ecd1935b1337cffd44442b9
8fe4fb0af93a4d0d67db0bebb23e37c71bf325dcbcdd240ea04daf58b47e1840 ede76f765abf60ec495bc6a577bb7216719bc43d
91e2f5788d5810eba7ba58737de1548a8ecacd014598bc0b143e041b17052552 bf5920360079a0a0226b8cd5f261d2b82ccb824a
945bbc825ea554f489d1fd51a73ddf2ea624ac7019a05205225c22a78ccfa8b4 a34106ac906dd14aeb75a54a1099b3b1a18b4af7
96bcec06264976f37460779acf28c5a7cfe8a3c0aae11a8ffcee05c0bddf08c6 79b459e67bb6e5e40173800888c81a58f6e99b6e
97552015f5ddfc3c8788c006944555408894450084f100867086bc1a2bb58dc8 99e019670d62db76b3da3db85be8fd42d2310e87
9a114025197c5bb95d94e63d55cd43790847b646b23cdf11ada4a00eff15fb48 c98077e0629282f5469cf3baf74cc3deb8a3ad39
9a296a5182d1d451a2e37f439b74daafa267523329f90f9a0d2007c334e23c9a dc2e1fd1613779e4abd5d5b31271683d6a689c22
9a6ec012e1a7da9dbe34194d478ad7c0db1822fb071df12981496ed104384113 d287b4e3df37279355f656ea81e536cc8c1e3fbd
9bea11c976fe014764c1be56a6f914b5a560317abd9988393382e5161aa0493c 81c48cccf5e430ffa50c085f8c1567217401dfdf
a040929a02ce53b4acf4f2ffc6981ce4496f755e6d45fe0b2a692bcd52523f36 711567c8c8c9bd755d72d038186a9df37124540b
a1339d33281a0b56e557d3d32b1ce7f9367eb094bd5fa72a7e5004c8ded7cafe 2e16a94a18b5cbccf56f50f3235ff85de7acf0c8
b085d70b964f191a73e4af0d54ae7a0e07aafdaf9b71dd0862138ab7325a24a2 54b07bad45b8e2407ffb0a6efbbe33c93ca384d5
b2fae53e14ccd7ab9212064701ae279c1d8988facb775fa8a008914e663988a8 762825d67de0669a7a09b26a3b8e33d736d34fa2
b4585f22e4ac756a4e8612a1361c5d9d031a93fd84febb778fa3068b0fc42dc2 f32818cb6475ee292aebedae23583885ebc82207
b676f2eddae8775cd36cb0f63cd1d4603961f49e6265ba013a2f0307b6d0b804 b6a1543902c3a03f8e8abcfad4f81ca6d13a0efd
bc4d809b15189d78db3e1d8cf4f9726a795da1643ca5f1358e1ddb0edc0d7eb3 fb5a48d0802040f2a8e90007691977a7e6c3f4cf
bd71fdf6da97e4cf62d1647add2581b07d79adf8397eb4ecba9c5e8488821423 9aaf297ac011353526513000c36afe40d5aed63c
be4b56cb5056c0136a526df444508daa36a0b54f42e4ac38f72af470e479654c a5bb4a97ceb32b7fa431de97835983a66f71cbde
beb00b30839b9bc32c32e4447905950641f26421b15ed089198b518ae2ea1b99 87111508d1aac1780cb1afcec6c990efbf3004c0
bef256daf26e9c69bdec1602359798f3caf71821a03e018257c53c65617f3d4a 93e143635c3c9dd627f352ec17b2a9af2cf776f8
bfd88fe1101c41ae3e801bf8be56350ee9bad1a6b9bd515edc5c6d5b8711ac44 6a385b268dde8b5af24f7a54831918e30835a6ba
bfff8fd04433487d6a8aa60c1a29767a9fc2bbb05e420f713a13b992891d3893 e2c9409f4dcee89aa17ccf0e3f65c529886a1951
c0076b9ef0531fb1a656d67c4ebe97cd5dbaa41ef44598acc2489878c92d8711 2c8553bbb143cd32ea9ea387fea298a8a693e910
c0a6f4dc63a24bfdcf54ef2a6a082a0a72de35803e2ff5ff527ae5d87206dfd5 1e0cf7b667f2e192260945c055392e773f424aa2
c32ffd9f46f936d16c3673990959434b9ad60aafbb9e7cf33654f144cc1ba143 898f2fa3e82ba014547bf356b8265f67380b9cd0
c741f70f4b2a8d88bf2e71c14122ef53ef10eba0cfa5e64cfa20f418853073e0 09cb597f86b2708f1ac339e3c0d9e9bfbb4db223
c90f26f0fb1b4018b22227519b5ca2b53e2ca5b3be5cf18efe1bef47380c5383 d122da4c59f14b5f2638aa9dd6eeeb0dc3fba961
cb3ccbb76031e5e0138f8dd39a23f9de47ffc35e43c1144cea27d46a5ab1cb5f 4e2254201895e6e36ee60ffafab912ed06178f39
cbb522d7b7f127ad6a0113865bdf1cd4102e7d0759af635a7cf4720dc963c53b 8ff04b7fa82e4524ae4d50fa639a8bdee2dd1bbc
cbb9c44d84b8043e1050ea31a69f514955d7bfd2e2c6b49301019ad61d9f5058 310a908fb6c69dd2444b80b5a2e61fb1124f1b95
d43af9b35473755c9684fc06d7d8cb70ee5c28e773fb294eb41ee71722924d24 d9743ae4303d0df712dc7e5a059f1e349af7e114
d48d3d23eedb50a459e55197601c27774b9d7b18c94d5a059511a10250b93168 188756e06e77ee24353c4e739a1fd6e1e2797e2b
d947432abde7b7fa90fc2e6b59101b1280e0e1c7e4e40fa3c6887fff57a7f4cf e4af2b26711a2b4827852f52662ceff08913713e
d95d0e8eda79525bf9beb11b14d2100d3294985f0c62d9fabd9cd999eccb7b1d 0a4823a660a4920a33ea935bc557ea254dbd12ee
dd6936fe21f8f077c123a1a521c12224f72255b73e03a7260693e8a24b0fa389 f08f593800b3f58f9a960cd5ebfa7baa17e81312
e0d3226aeb1163c2e48ff9be3b50b4c6431be7bb1eacc5c36b5d5ec509039a08 40e4e4f223ef38cab0ae577ff221301634dbbc92
e23d4a036d7b70e9f595b1422079d2b91edfbb1fb651a0633eaa8a9dc5f80703 b599f8afb094f5e320d60aadce4e56a42e6e42ed
e35d28419ed02025cfa69038cd623962458da5c695fbdea3c22b0bfb25897092 d3ecc73a656ecce1da769a56fb9cf3866d57e581
e3b6a2db2ed7ce48842f7ac53241c7b71d54144bfb40c11f3f1d0b42f5eea12d 1aedfe413990b42459be01f252d545f65a39dc11
e59aaa816009c22bff5b25bad37df306f049797c1f81d85ab089e657bd8f0044 739110abff55b35a7c0925d5b2ba08a06bab1f6d
e74fbda55bd564c473a36b441aa799c8a68e077440e8288b9fa1e50e4bbaca11 861ce7fe2da54a8b08fe2811fabea366f860592f
e778f0f095fe843729cd1a0082179e5314a9c291442805e1fb1d8fb6b8886c3a eb41c8aefcd59e5148f5bd8bf4872093412bd3f4
e793c9b02fd8aa13e21c31228accb08119643b749c898964b1746d46c3d4cbd2 5379bf5aaa2b4acf5480e1d89bc09df2b20366cb
eaa962c4fa4a6bafebe415196d351ccd888d4f53f3fa8ae6d7c466a94e6042bb e08c9bdb2549b3f17c86d6b242870bd06ba0d9e4
ebc5570c29018c4d67b1aa127baf12f703b4611ebc17b7dab5573894179b93fa f77dc5fdc4e89a1b7764a7f51da0ccbf87609a6d
edf7ebbca27a2a384d387b7d4010c666e2edb4843e4c29b4ae1d5b9332e6b24d 47b8cdffe56feef8b2ec2f4e0ef925b08e3c6bc3
eec5496b988ce98625b934092eec2908bed0b0f316c2d4730c84eaf1f3d34881 d3948a4c62132a192eccaf728a7d36d79a1cdc67
efc65cadbb59adb6efe84da22311b35624b71b3b1ea0da8b6655174ec8978646 b6a797823d74859bf73c9f939a957975528c6d47
f015ce3cc239bfef064be9f1d2c417e1a0264a0a94be1f0c8d121864eb6949cc f27717fa5ea8fef63d71d568bac9460c38d8afb0
f1c1b50ae5a20dd8030ec9f6bc24823dd367b5255759b4e71b61fce9f7375d73 4232b616fa04fdfe5d4b7ac3fdf74c401d5a43af
f356bea244b7a91eb35d53ca9ad7864ace018e2d35d5f8f96ddf68a6f41aa474 a7a506b12ca60960eed197e970aebc3b196cdb21
f3896f88fe7c0a882766a7fa6ad2749fb57a7f3e98fb769c1fa7b09c2c44d5ae c5efedccd88d21c648e4e3d7142ea71693e59801
fb8fec759169b9106b1e511644c618c51304373f6c0643088d8beffd1b997599 9c5fd06c63a35f93ca939808ad8c87a52c5cc137
fd73dad31c644ff1b43bef0ccdda96710b9cd9875eca7e31707af3e96d522bbd b503f7763b61826a12aa1853eb032194bffececa
fe7696573855773e37a95e7ad4d9cc96c30157c15d31765ba9b15704e1ae78fd 8cfb1c75bc02d39f4e2e48d9f96054aac4b34ffa
ffe943d793424b4f7c440c1c3d648d5363f34b82dc87aa7a9f118fc5dee101f1 47d0e7b122ff9d2cf5d95760b3b1b17095ef617a'

LC_ALL=C
export LC_ALL
FACT_KEYS='platform mac_version chip win_build win_edition arch memory_bytes disk_free_bytes is_root admin virt managed sandbox_user wsl_launch claude_found claude_version logged_in subscription_type net_blocked net_filtered net_untrusted ci_runner'
for key in $FACT_KEYS; do printf -v "F_$key" '%s' ''; done
NETWORK_KNOWN=0
RED=0
YELLOW=0
WORK=''

message() {
  local name="M_${1//./_}"
  printf '%s' "${!name}"
}
ascii() { /usr/bin/tr -cd '\40-\176'; }
set_fact() {
  case " $FACT_KEYS " in
    *" $1 "*) printf -v "F_$1" '%s' "$(printf '%s' "$2" | ascii)"
      [ "$1" != net_blocked ] || NETWORK_KNOWN=1 ;;
  esac
}
read_facts() {
  local key value
  while IFS='=' read -r key value || [ -n "$key" ]; do
    set_fact "$key" "$value"
  done < "$1"
}
emit() {
  local id="$1" color="$2" item="${3:-}" body key value prefix rest token suffix=''
  shift 3
  if [ "$color" = red ] && [ "$F_ci_runner" = 1 ]; then
    case " $R_ciRunner_softens " in
      *" $item "*) color=yellow; suffix="$(message check.ci_suffix)" ;;
    esac
  fi
  body="$(message "$id")"
  while [ "$#" -ge 2 ]; do
    key="$1"; value="$(printf '%s' "$2" | ascii)"; shift 2
    token="{$key}"; rest="$body"; body=''
    while [[ "$rest" == *"$token"* ]]; do
      prefix="${rest%%"$token"*}"
      body="$body$prefix$value"
      rest="${rest#*"$token"}"
    done
    body="$body$rest"
  done
  case "$color" in
    red) RED=1; printf '%s ' "$(message mark.red)" ;;
    yellow) YELLOW=1; printf '%s ' "$(message mark.yellow)" ;;
    green) printf '%s ' "$(message mark.green)" ;;
  esac
  printf '%s%s\n' "$body" "$suffix"
}
number() { [[ "$1" =~ ^[0-9]{1,16}$ ]]; }
version_valid() { [[ "$1" =~ ^[0-9]+(\.[0-9]+)*$ ]]; }
version_ge() {
  /usr/bin/awk -v a="$1" -v b="$2" 'BEGIN {
    na=split(a,aa,"."); nb=split(b,bb,"."); n=na>nb?na:nb;
    for(i=1;i<=n;i++) { if(aa[i]+0>bb[i]+0) exit 0; if(aa[i]+0<bb[i]+0) exit 1 } exit 0
  }'
}
verdict() {
  printf '\n'
  if [ "$RED" = 1 ]; then
    printf '%s\n' "$(message verdict.fail)" '@@board step=check status=fail code=CHECK_RED'
    return 20
  elif [ "$YELLOW" = 1 ]; then
    printf '%s\n' "$(message verdict.notes)" '@@board step=check status=ok code=CHECK_NOTES'
  else
    printf '%s\n' "$(message verdict.ok)" '@@board step=check status=ok code=CHECK_OK'
  fi
}
evaluate() {
  local level gb host
  printf '%s\n' "$(message check.title)" "$(message check.nothing_installed)"
  if [ "$F_platform" != darwin ]; then
    emit check.wrong_platform_mac red platform
    verdict; return $?
  fi
  emit check.platform_mac green platform
  [ "$F_is_root" != 1 ] || emit check.root red root
  if ! version_valid "$F_mac_version"; then emit mac.version.unknown yellow mac-version
  elif version_ge "$F_mac_version" "$R_mac_minVersion"; then emit mac.version.ok green mac-version version "$F_mac_version"
  else emit mac.version.fail red mac-version version "$F_mac_version" min "$R_mac_minVersion"; fi
  case "$F_chip" in
    arm64) emit mac.chip.apple green chip ;;
    x86_64) emit mac.chip.intel green chip ;;
    *) emit mac.chip.unknown yellow chip ;;
  esac
  if number "$F_memory_bytes"; then
    level=$(/usr/bin/awk -v bytes="$F_memory_bytes" -v min="$R_memory_minGB" -v rec="$R_memory_recommendedGB" -v tol="$R_memory_toleranceGB" 'BEGIN {g=bytes/1073741824; print (g<min-tol?"fail":g<rec-tol?"warn":"ok")}')
    gb=$(/usr/bin/awk -v bytes="$F_memory_bytes" 'BEGIN {printf "%.0f",int(bytes/1073741824+0.5)}')
    case "$level" in
      fail) emit memory.fail red memory gb "$gb" min "$R_memory_minGB" ;;
      warn) emit memory.warn yellow memory gb "$gb" recommended "$R_memory_recommendedGB" ;;
      ok) emit memory.ok green memory gb "$gb" ;;
    esac
  else emit memory.unknown yellow memory; fi
  if number "$F_disk_free_bytes"; then
    gb=$(/usr/bin/awk -v bytes="$F_disk_free_bytes" 'BEGIN {printf "%.0f",int(bytes/1000000000)}')
    if [ "$gb" -lt "$R_mac_minFreeDiskGB" ]; then emit disk.fail red disk gb "$gb" min "$R_mac_minFreeDiskGB"
    else emit disk.ok green disk gb "$gb"; fi
  else emit disk.unknown yellow disk; fi
  if [ "$F_claude_found" != 1 ]; then emit claude.missing yellow claude
  elif ! version_valid "$F_claude_version"; then emit claude.unknown yellow claude
  elif version_ge "$F_claude_version" "$R_claude_minVersion"; then emit claude.ok green claude version "$F_claude_version"
  else emit claude.old red claude version "$F_claude_version" min "$R_claude_minVersion"; fi
  [[ "$F_subscription_type" =~ ^[a-z0-9_-]{1,24}$ ]] || F_subscription_type=''
  if [ "$F_logged_in" = 0 ]; then emit tier.not_logged_in yellow tier
  elif [ "$F_subscription_type" = "$R_claude_requiredSubscriptionType" ]; then emit tier.max green tier
  elif [ -n "$F_subscription_type" ]; then emit tier.other red tier tier "$F_subscription_type"
  else emit tier.unknown yellow tier; fi
  local offline=1
  for host in $ENDPOINTS; do
    case " $F_net_blocked " in *" $host "*) : ;; *) offline=0 ;; esac
  done
  if [ "$offline" = 1 ]; then emit net.offline red network
  else for host in $F_net_blocked; do emit net.blocked red network host "$host"; done; fi
  if [ "$offline" != 1 ]; then
    [ "$F_net_untrusted" != 1 ] || emit net.untrusted red network
    [ "$F_net_filtered" != 1 ] || emit net.filtered yellow network
  fi
  if [ -z "$F_net_blocked" ] && [ "$F_net_untrusted" != 1 ] && [ "$F_net_filtered" != 1 ]; then
    if [ "$NETWORK_KNOWN" = 1 ]; then emit net.ok green network
    else emit net.unknown yellow network; fi
  fi
  verdict
}

# Each command has its own process group, including any wrapper descendants.
# Killing the group bounds capture pipes without depending on process listings.
# Auth stdout stays only in shell memory.
bounded() (
  local seconds="$1" pid watcher result
  shift
  set -m
  "$@" 2>/dev/null & pid=$!
  (
    /bin/sleep "$seconds"
    kill -KILL -- "-$pid" 2>/dev/null || :
  ) >/dev/null 2>/dev/null & watcher=$!
  wait "$pid" 2>/dev/null; result=$?
  kill -KILL -- "-$pid" 2>/dev/null || :
  kill -KILL -- "-$watcher" 2>/dev/null || :
  wait "$watcher" 2>/dev/null || :
  return "$result"
)
cleanup() { [ -z "$WORK" ] || /bin/rm -rf "$WORK"; }

classify_curl() {
  case "$1" in 0) printf ok ;; 60|51) printf untrusted ;; *) printf blocked ;; esac
}
classify_chain() (
  local chain="$1" prefix chainwork cert fingerprint aki usable=0 clean=0
  chainwork=$(/usr/bin/mktemp -d "${TMPDIR:-/tmp}/board-chain.XXXXXX") || { printf unknown; return; }
  trap '/bin/rm -rf "$chainwork"' EXIT
  prefix="$chainwork/chain"
  /usr/bin/awk -v prefix="$prefix" '
    /-----BEGIN CERTIFICATE-----/ {n++; file=prefix ".cert" n; active=1}
    active {print > file}
    /-----END CERTIFICATE-----/ {close(file); active=0}
  ' "$chain"
  # Globbing is enabled only for our private certificate filenames.
  set +f
  for cert in "$prefix".cert*; do
    [ -f "$cert" ] || continue
    fingerprint=$(/usr/bin/openssl x509 -in "$cert" -noout -fingerprint -sha256 2>/dev/null | /usr/bin/awk -F= '{print $2}' | /usr/bin/tr -d ':' | /usr/bin/tr 'A-F' 'a-f')
    [[ "$fingerprint" =~ ^[a-f0-9]{64}$ ]] || continue
    usable=1
    aki=$(/usr/bin/openssl x509 -in "$cert" -text -noout 2>/dev/null | /usr/bin/awk '
      /X509v3 Authority Key Identifier/ {inside=1; next}
      inside && /X509v3|Signature Algorithm/ {exit}
      inside {gsub(/^[ \t]+/, ""); sub(/^keyid:/, ""); if($0 ~ /^[0-9A-Fa-f:]+$/) {gsub(/:/, ""); print tolower($0); exit}}
    ')
    if printf '%s\n' "$MOZILLA_ROOTS" | /usr/bin/awk -v fp="$fingerprint" -v aki="$aki" '$1==fp || (aki!="" && $2==aki) {found=1} END {exit !found}'; then clean=1; fi
  done
  if [ "$clean" = 1 ]; then printf clean
  elif [ "$usable" = 1 ]; then printf filtered
  else printf unknown; fi
)
probe_filter() {
  local endpoint="$1" prefix="$2" host result
  host="${endpoint%:*}"
  [[ "$endpoint" == *:* ]] || endpoint="$endpoint:443"
  bounded 10 /usr/bin/openssl s_client -connect "$endpoint" -servername "$host" -showcerts </dev/null > "$prefix.chain"
  result=$(classify_chain "$prefix.chain")
  case "$result" in clean) printf 0 > "$prefix.result" ;; filtered) printf 1 > "$prefix.result" ;; esac
}
probe_network() {
  local host index=0 pid result any=0 filters='github.com registry.npmjs.org'
  if [ "${CAMPAIGN_BOARD_CHECK_TEST:-}" = 1 ] && [ -n "${CAMPAIGN_BOARD_CHECK_ENDPOINTS:-}" ]; then
    ENDPOINTS="$CAMPAIGN_BOARD_CHECK_ENDPOINTS"
    filters="$ENDPOINTS"
  fi
  local pids=()
  WORK=$(/usr/bin/mktemp -d "${TMPDIR:-/tmp}/board-check.XXXXXX") || return
  trap cleanup EXIT
  trap 'cleanup; exit 20' INT TERM HUP
  for host in $ENDPOINTS; do
    index=$((index+1))
    (
      unset SSLKEYLOGFILE
      CURL_SSL_BACKEND=secure-transport bounded 13 /usr/bin/curl -q -sS -o /dev/null --connect-timeout 8 --max-time 12 "https://$host/" 2>/dev/null
      printf '%s' "$?" > "$WORK/net.$index"
    ) & pids[${#pids[@]}]=$!
  done
  index=0
  for host in $filters; do
    index=$((index+1))
    probe_filter "$host" "$WORK/filter.$index" & pids[${#pids[@]}]=$!
  done
  for pid in "${pids[@]}"; do wait "$pid" 2>/dev/null || :; done
  F_net_blocked=''; F_net_untrusted=0; NETWORK_KNOWN=1; index=0
  for host in $ENDPOINTS; do
    index=$((index+1)); result=$(/bin/cat "$WORK/net.$index" 2>/dev/null)
    case "$(classify_curl "$result")" in
      ok) : ;;
      untrusted) F_net_untrusted=1 ;;
      *) F_net_blocked="${F_net_blocked:+$F_net_blocked }$host" ;;
    esac
  done
  index=0
  for host in $filters; do
    index=$((index+1))
    if [ -f "$WORK/filter.$index.result" ]; then
      any=1; result=$(/bin/cat "$WORK/filter.$index.result")
      [ "$result" != 1 ] || F_net_filtered=1
    fi
  done
  if [ "$any" = 1 ] && [ -z "$F_net_filtered" ]; then F_net_filtered=0; fi
  cleanup; WORK=''
}
probe_chip() {
  local value
  value=$(bounded 2 /usr/sbin/sysctl -n hw.optional.arm64)
  if [ "$value" = 1 ]; then F_chip=arm64
  else
    value=$(bounded 2 /usr/bin/uname -m)
    [ "$value" != x86_64 ] || F_chip=x86_64
  fi
}
probe() {
  local value executable='' auth logged tier variable
  value=$(bounded 2 /usr/bin/uname -s)
  [ "$value" = Darwin ] || { F_platform=other; return; }
  F_platform=darwin
  F_mac_version=$(bounded 2 /usr/bin/sw_vers -productVersion)
  probe_chip
  F_memory_bytes=$(bounded 2 /usr/sbin/sysctl -n hw.memsize)
  if [ "${CAMPAIGN_BOARD_CHECK_TEST:-}" = 1 ] && [ -n "${CAMPAIGN_BOARD_CHECK_MEMORY_BYTES:-}" ]; then
    set_fact memory_bytes "$CAMPAIGN_BOARD_CHECK_MEMORY_BYTES"
  fi
  F_disk_free_bytes=$(bounded 2 /bin/df -Pk "$HOME" | /usr/bin/awk 'NR==2 {printf "%.0f",$4*1024}')
  value=$(bounded 2 /usr/bin/id -u)
  if [ "$value" = 0 ]; then F_is_root=1; elif number "$value"; then F_is_root=0; fi
  variable="$R_ciRunner_variable"
  if [ "${!variable}" = 1 ] && [ "${RUNNER_ENVIRONMENT:-}" = "$R_ciRunner_requiresRunnerEnvironment" ]; then F_ci_runner=1; else F_ci_runner=0; fi
  executable=$(command -v claude)
  if [ -z "$executable" ] || [ ! -x "$executable" ]; then
    executable=''
    for value in "$HOME/.local/bin/claude" "$HOME/.claude/local/claude"; do
      if [ -x "$value" ]; then executable="$value"; break; fi
    done
  fi
  if [ -n "$executable" ]; then
    F_claude_found=1
    value=$(bounded 4 "$executable" --version)
    F_claude_version=$(printf '%s' "$value" | /usr/bin/grep -Eo '[0-9]+\.[0-9]+\.[0-9]+' | /usr/bin/head -1)
    auth=$(bounded 5 "$executable" auth status --json)
    logged=$(printf '%s' "$auth" | /usr/bin/plutil -extract loggedIn raw -o - - 2>/dev/null) || logged=''
    tier=$(printf '%s' "$auth" | /usr/bin/plutil -extract subscriptionType raw -o - - 2>/dev/null) || tier=''
    [ "$tier" != null ] || tier=''
    if [ -z "$tier" ]; then
      tier=$(printf '%s' "$auth" | /usr/bin/plutil -extract planTier raw -o - - 2>/dev/null) || tier=''
      case "$tier" in max*) tier=max ;; null) tier='' ;; esac
    fi
    auth=''
    case "$logged" in true|1) F_logged_in=1 ;; false|0) F_logged_in=0 ;; esac
    set_fact subscription_type "$tier"
  else F_claude_found=0; fi
  if [ "${CAMPAIGN_BOARD_CHECK_NO_NETWORK:-}" != 1 ]; then probe_network; fi
}

set -f
if [ "${1:-}" = --facts ]; then
  if [ "$#" = 2 ] && [ -r "$2" ]; then read_facts "$2" 2>/dev/null; fi
else
  probe 2>/dev/null
fi
evaluate
exit $?
